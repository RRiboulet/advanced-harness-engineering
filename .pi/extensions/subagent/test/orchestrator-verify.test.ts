// The verification command (ticket 09, R28): how a command line is invoked, how
// its result is classified, how much output is kept, and what the settlement
// boundary does with each outcome through the fake extension host.
//
// The rule this file protects is fail-open: only a command that ran to
// completion with a non-zero exit is evidence against the change. A timeout, an
// output cap, a shell that will not start or a result of the wrong shape settles
// the run and says so — the gate's own failure must never become the run's trap.
//
// The timeout path is exercised twice: once against the classifier with a
// scripted result, and once against a real process that has to be killed. The
// second is deliberately a real spawn — a test that only scripts `killed: true`
// cannot show that a session survives one.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import type { ExecResult } from "@earendil-works/pi-coding-agent";

import { captureCandidate, type CandidateSnapshot } from "../../orchestrator/candidate.ts";
import { gateConfigPath } from "../../orchestrator/config.ts";
import {
	STRICT_ENV_DIGEST,
	createStrictVerifier,
	strictAttestationDigest,
	validateStrictVerifierConfig,
	verifyStrictAttestation,
	type StrictVerifierConfig,
} from "../../orchestrator/strict-verifier.ts";
import { GATE_ENTRY_TYPE, type GateVerdict } from "../../orchestrator/gate.ts";
import type { OrchestratorRole } from "../../orchestrator/role.ts";
import {
	boundVerificationOutput,
	classifyVerification,
	classifyVerificationEvidence,
	detectWeakCommand,
	detectZeroTests,
	runVerification,
	verificationFailedOpen,
	verificationInvocation,
} from "../../orchestrator/verify.ts";
import orchestratorExtension from "../../orchestrator/index.ts";
import { createFakeHost } from "./fake-pi.ts";

type Entry = Record<string, unknown>;

function execResult(overrides: Partial<ExecResult> = {}): ExecResult {
	return { stdout: "", stderr: "", code: 0, killed: false, truncated: false, ...overrides };
}

const SPEC = { command: "node --test", timeoutMs: 1_000, maxOutputBytes: 200 };

// --- Invocation and shaping -------------------------------------------------

test("a verification command runs through the platform's non-interactive shell", () => {
	assert.deepEqual(verificationInvocation("npm test", "linux"), { command: "bash", args: ["-lc", "npm test"] });
	assert.deepEqual(verificationInvocation("npm test", "darwin"), { command: "bash", args: ["-lc", "npm test"] });
	const windows = verificationInvocation("npm test", "win32");
	assert.equal(windows.command, "powershell");
	assert.ok(windows.args.includes("-NonInteractive"));
	assert.equal(windows.args.at(-1), "npm test");
});

test("verification output keeps both ends when it exceeds the cap", () => {
	assert.equal(boundVerificationOutput("short", "", 200), "short");
	assert.equal(boundVerificationOutput("", "only stderr", 200), "only stderr");
	assert.equal(boundVerificationOutput("out", "err", 200), "out\n--- stderr ---\nerr");

	const long = `${"A".repeat(600)}${"Z".repeat(600)}`;
	const bounded = boundVerificationOutput(long, "", 200);
	assert.ok(Buffer.byteLength(bounded, "utf8") <= 200, "bounded output never exceeds maxBytes");
	assert.match(bounded, /^A/, "the head survives");
	assert.match(bounded, /Z$/, "the tail survives — that is where a failing assertion lives");
	assert.match(bounded, /bytes omitted/);
});

test("boundVerificationOutput respects UTF-8 codepoint boundaries and strict maxBytes", () => {
	assert.equal(boundVerificationOutput("hello", "world", 0), "");
	assert.equal(boundVerificationOutput("hello", "world", -10), "");

	// Multi-byte UTF-8 characters: 3-byte box drawing '─', 4-byte emoji '🚀', 2-byte 'é'.
	const multi = `${"─".repeat(50)} middle ${"é".repeat(30)} ${"🚀".repeat(50)}`;
	for (const limit of [1, 2, 3, 5, 10, 25, 64, 100, 150]) {
		const out = boundVerificationOutput(multi, "", limit);
		assert.ok(
			Buffer.byteLength(out, "utf8") <= limit,
			`limit ${limit}: got ${Buffer.byteLength(out, "utf8")} bytes`,
		);
		assert.equal(out.includes("\uFFFD"), false, `limit ${limit}: must never contain replacement char`);
	}
});

test("classification names the reason a reader can act on", () => {
	assert.deepEqual(classifyVerification(execResult()), { status: "passed", exitCode: 0 });
	assert.deepEqual(classifyVerification(execResult({ code: 1 })), { status: "failed", exitCode: 1 });
	assert.deepEqual(classifyVerification(execResult({ code: 143, killed: true })), { status: "timed-out", exitCode: 143 });
	assert.deepEqual(
		classifyVerification(execResult({ code: 1, killed: true, truncated: true })),
		{ status: "truncated", exitCode: 1 },
		"an output cap is named as one, not as a timeout",
	);
	assert.deepEqual(classifyVerification({ nonsense: true }), { status: "unavailable", exitCode: null });
});

test("every status that says nothing about the change is fail-open", () => {
	assert.equal(verificationFailedOpen(null), false);
	assert.equal(verificationFailedOpen({ status: "passed" } as never), false);
	assert.equal(verificationFailedOpen({ status: "failed" } as never), false);
	for (const status of ["timed-out", "truncated", "unavailable", "weak-command", "inconclusive"] as const) {
		assert.equal(verificationFailedOpen({ status } as never), true, status);
	}
});

// --- Evidence: a zero exit code is not enough --------------------------------

test("a command that discards its own failure is named, and a pipeline redirection is not", () => {
	for (const [command, construct] of [
		["node --test || true", "|| true"],
		["npm test || :", "|| :"],
		["npm test; true", "; true"],
		["npm test; exit 0", "; exit 0"],
		["set +e; npm test", "set +e"],
		["npm test 2>/dev/null", "2>/dev/null"],
	] as const) {
		assert.equal(detectWeakCommand(command), construct, command);
	}
	for (const command of [
		"node --test",
		// Mid-pipeline: the redirection applies to one stage, not to the exit code
		// the whole command line reports.
		"npm test 2>/dev/null | tail -20",
		"node -e 'process.exit(0)'",
	]) {
		assert.equal(detectWeakCommand(command), null, command);
	}
});

test("a run that reports zero tests is named, and a zero-failure summary is not", () => {
	for (const [output, indicator] of [
		["  0 passing (3ms)", "0 passing"],
		["No tests found", "no tests found"],
		["Ran 0 tests, 0 failures", "ran 0 tests"],
		["0 tests completed", "0 tests"],
		["No test files found, exiting with code 0", "no test files"],
	] as const) {
		assert.equal(detectZeroTests(output), indicator, output);
	}
	// The success line of the same runner: "0 tests failed" says everything passed.
	assert.equal(detectZeroTests("pass 12\nfail 0\n0 tests failed"), null);
	assert.equal(detectZeroTests("10 passing"), null, "a zero digit inside a larger count is not zero tests");
	assert.equal(detectZeroTests("12 tests passed"), null);
});

test("classification qualifies the exit code with weak, zero-test and pattern evidence", () => {
	const passed = classifyVerificationEvidence({ result: execResult(), command: "node --test", output: "pass 3" });
	assert.deepEqual(passed, { status: "passed", exitCode: 0, evidence: null });

	const weak = classifyVerificationEvidence({ result: execResult(), command: "node --test || true", output: "pass 3" });
	assert.equal(weak.status, "weak-command");
	assert.equal(weak.exitCode, 0, "the exit code is still reported, it is just not trusted");
	assert.equal(weak.evidence, "|| true");
	assert.equal(verificationFailedOpen(weak as never), true);
	// A weak command is never `passed`, whatever the exit code says.
	assert.equal(
		classifyVerificationEvidence({ result: execResult({ code: 1 }), command: "npm test; exit 0", output: "" }).status,
		"weak-command",
	);

	const zero = classifyVerificationEvidence({ result: execResult(), command: "node --test", output: "0 passing" });
	assert.equal(zero.status, "inconclusive");
	assert.equal(zero.evidence, "0 passing");
	assert.equal(verificationFailedOpen(zero as never), true);

	const mismatch = classifyVerificationEvidence({
		result: execResult(),
		command: "node --test",
		output: "pass 3",
		successPattern: "fail 0",
	});
	assert.equal(mismatch.status, "failed");
	assert.equal(mismatch.evidence, "fail 0");
	assert.equal(verificationFailedOpen(mismatch as never), false, "a mismatch is evidence against the change");

	assert.equal(
		classifyVerificationEvidence({ result: execResult(), command: "node --test", output: "pass 3", successPattern: "pass \\d+" }).status,
		"passed",
	);

	// The fail-open statuses keep precedence: a timeout says nothing, even about a
	// weak command.
	assert.equal(
		classifyVerificationEvidence({ result: execResult({ code: 143, killed: true }), command: "node --test || true", output: "" }).status,
		"timed-out",
	);
	assert.equal(
		classifyVerificationEvidence({ result: {}, command: "node --test || true", output: "" }).status,
		"unavailable",
	);

	// A pattern that does not compile is ignored rather than thrown.
	assert.equal(
		classifyVerificationEvidence({ result: execResult(), command: "node --test", output: "pass 3", successPattern: "(" }).status,
		"passed",
	);
});

test("runVerification computes the bounded output before classifying and names the evidence", async () => {
	const weak = await runVerification(
		{ ...SPEC, command: "node --test || true" },
		{ exec: async () => execResult({ stdout: "pass 3" }) },
	);
	assert.equal(weak.status, "weak-command");
	assert.match(weak.summary, /\|\| true/);

	const zero = await runVerification(SPEC, { exec: async () => execResult({ stdout: "0 passing" }) });
	assert.equal(zero.status, "inconclusive");
	assert.match(zero.summary, /0 passing/);

	const mismatch = await runVerification(
		{ ...SPEC, successPattern: "fail 0" },
		{ exec: async () => execResult({ stdout: "pass 4" }) },
	);
	assert.equal(mismatch.status, "failed");
	assert.match(mismatch.summary, /successPattern/);

	const matched = await runVerification(
		{ ...SPEC, successPattern: "pass \\d+" },
		{ exec: async () => execResult({ stdout: "pass 4" }) },
	);
	assert.equal(matched.status, "passed");

	// A bad regex must not throw; the summary says it was ignored.
	const bad = await runVerification(
		{ ...SPEC, successPattern: "(" },
		{ exec: async () => execResult({ stdout: "pass 4" }) },
	);
	assert.equal(bad.status, "passed");
	assert.match(bad.summary, /successPattern/);
});

test("runVerification maps passed, failed, killed, truncated, throwing and malformed results", async () => {
	const pass = await runVerification(SPEC, { exec: async () => execResult({ stdout: "ok" }) });
	assert.equal(pass.status, "passed");
	assert.equal(pass.exitCode, 0);
	assert.equal(pass.output, "ok");
	assert.equal(typeof pass.durationMs, "number");

	const fail = await runVerification(SPEC, {
		exec: async () => execResult({ stdout: "1 failing", stderr: "AssertionError: boom", code: 1 }),
	});
	assert.equal(fail.status, "failed");
	assert.equal(fail.exitCode, 1);
	assert.match(fail.output, /AssertionError: boom/);
	assert.match(fail.summary, /exit code 1/);

	const timeout = await runVerification(SPEC, { exec: async () => execResult({ code: 143, killed: true }) });
	assert.equal(timeout.status, "timed-out");
	assert.equal(timeout.killed, true);
	assert.match(timeout.summary, /terminated/);

	const truncated = await runVerification(SPEC, {
		exec: async () => execResult({ code: 1, killed: true, truncated: true, stdout: "x".repeat(500) }),
	});
	assert.equal(truncated.status, "truncated");
	assert.ok(Buffer.byteLength(truncated.output, "utf8") < 400);

	const threw = await runVerification(SPEC, {
		exec: async () => {
			throw new Error("spawn bash ENOENT");
		},
	});
	assert.equal(threw.status, "unavailable");
	assert.match(threw.summary, /ENOENT/);

	const malformed = await runVerification(SPEC, { exec: async () => ({}) as never });
	assert.equal(malformed.status, "unavailable");
});

test("runVerification passes the timeout, a generous capture buffer and the abort signal to the host", async () => {
	const seen: Record<string, unknown>[] = [];
	const controller = new AbortController();
	await runVerification(SPEC, {
		cwd: "/tmp/project",
		signal: controller.signal,
		exec: async (command, args, options) => {
			seen.push({ command, args, ...options });
			return execResult();
		},
	});
	assert.equal(seen[0]?.command, "bash");
	assert.deepEqual(seen[0]?.args, ["-lc", "node --test"]);
	assert.equal(seen[0]?.cwd, "/tmp/project");
	assert.equal(seen[0]?.timeout, 1_000);
	assert.equal(seen[0]?.maxBuffer, Math.max(2 * 1024 * 1024, SPEC.maxOutputBytes * 4));
	assert.equal(seen[0]?.signal, controller.signal);
});

test("a real command emitting >16 KB passes with bounded output rather than getting killed or truncated", async () => {
	const outcome = await runVerification(
		{ command: "node -e \"process.stdout.write('A'.repeat(15000) + 'TAIL_END_' + 'Z'.repeat(15000))\"", timeoutMs: 10_000, maxOutputBytes: 16_000 },
		{
			exec: (command, args, options) =>
				import("node:child_process").then(async ({ execFile }) => await new Promise<ExecResult>((resolve) => {
					execFile(command, args, { timeout: options?.timeout, maxBuffer: options?.maxBuffer, encoding: "utf8" }, (error, stdout, stderr) => {
						const code = (error as { code?: unknown } | null)?.code;
						const truncated = code === "ENOBUFS";
						const killed = Boolean((error as { killed?: boolean } | null)?.killed) || truncated;
						resolve({
							stdout: stdout ?? "",
							stderr: stderr ?? "",
							code: error ? (typeof code === "number" ? code : 1) : 0,
							killed,
							truncated,
						});
					});
				})),
		},
	);
	assert.equal(outcome.status, "passed");
	assert.equal(outcome.truncated, false);
	assert.ok(Buffer.byteLength(outcome.output, "utf8") <= 16_000);
	assert.match(outcome.output, /^A/);
	assert.match(outcome.output, /Z$/);
});

test("a real command that outlives its timeout is killed and reported, not passed", async () => {
	const startedAt = Date.now();
	const outcome = await runVerification(
		{ command: 'node -e "setTimeout(() => {}, 5000)"', timeoutMs: 150, maxOutputBytes: 4_000 },
		{ exec: (command, args, options) => import("node:child_process").then(async ({ execFile }) => await new Promise<ExecResult>((resolve) => {
			execFile(command, args, { timeout: options?.timeout, maxBuffer: options?.maxBuffer, encoding: "utf8" }, (error, stdout, stderr) => {
				const signal = (error as { signal?: string } | null)?.signal;
				const code = error ? (signal === "SIGKILL" ? 137 : 143) : 0;
				resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code, killed: Boolean(error), truncated: false });
			});
		})) },
	);
	const elapsed = Date.now() - startedAt;
	assert.equal(outcome.status, "timed-out");
	assert.equal(outcome.killed, true);
	assert.ok(elapsed < 4_000, `the timeout must end the process, not wait it out (took ${elapsed} ms)`);
});

// --- The settlement boundary ------------------------------------------------

async function withTempProject<T>(config: unknown, fn: (cwd: string) => Promise<T>): Promise<T> {
	const dir = await mkdtemp(path.join(tmpdir(), "orchestrator-verify-test-"));
	try {
		await mkdir(path.join(dir, ".pi"), { recursive: true });
		await writeFile(gateConfigPath(dir), JSON.stringify(config, null, 2));
		return await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

function assistantCall(id: string, name: string, args: Record<string, unknown>): Entry {
	return {
		type: "message",
		id: `msg-${id}`,
		message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] },
	};
}

function toolResult(id: string, toolName: string, options: { text?: string; isError?: boolean } = {}): Entry {
	return {
		type: "message",
		id: `result-${id}`,
		message: {
			role: "toolResult",
			toolCallId: id,
			toolName,
			content: [{ type: "text", text: options.text ?? "ok" }],
			isError: options.isError ?? false,
		},
	};
}

function editedBranch(): Entry[] {
	return [assistantCall("e1", "edit", { path: "src/a.ts" }), toolResult("e1", "edit")];
}

function boundaryEvent(entries: Entry[] = []) {
	return { entries, continue: false, context: { pendingMessages: [] }, outcome: "completed" };
}

interface BoundaryProposal {
	entries?: ({ type?: string; customType?: string; data?: GateVerdict } & Entry)[];
	continue?: boolean;
}

function verdictOf(result: unknown): GateVerdict {
	const proposal = (result ?? {}) as BoundaryProposal;
	const entry = proposal.entries?.find((candidate) => candidate.customType === GATE_ENTRY_TYPE);
	assert.ok(entry?.data, "the boundary must record a verdict");
	return entry.data;
}

function continuationOf(result: unknown): string {
	const proposal = (result ?? {}) as BoundaryProposal;
	const entry = proposal.entries?.find((candidate) => candidate.type === "custom_message");
	return String(entry?.content ?? "");
}

function newHost(
	cwd: string,
	branch: Entry[] = [],
	exec?: (command: string, args: string[], options: Record<string, unknown>) => Promise<ExecResult>,
	role: OrchestratorRole = "parent",
) {
	const host = createFakeHost({ sessionId: "orchestrator-verify-test", cwd, branch, exec: exec as never });
	orchestratorExtension(host.pi, { role });
	return host;
}

test("with no configuration no command runs and nothing blocks", async () => {
	await withTempProject({ version: 1 }, async (cwd) => {
		const host = newHost(cwd, editedBranch());
		const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
		const verdict = verdictOf(result);
		assert.equal(verdict.decision, "report");
		assert.equal(verdict.verification, null);
		assert.equal(result.continue, undefined);
		assert.equal(host.execCalls.length, 0, "no command is configured, so nothing runs");
		// The report still names the unverified edits: ticket 08's proxy is kept
		// for the report, and there was no successful shell call.
		assert.ok(verdict.reasons.some((reason) => reason.code === "edits-without-verification"));
	});
});

test("a configured verification command that passes reports clear, spends 0 attempts, and emits a display-only report", async () => {
	await withTempProject(
		{ version: 1, verification: { command: "node -e 'process.exit(0)'", timeoutMs: 30_000 } },
		async (cwd) => {
			const host = newHost(cwd, editedBranch());
			const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
			const verdict = verdictOf(result);

			assert.equal(verdict.decision, "report");
			assert.deepEqual(verdict.blockedBy, []);
			assert.equal(verdict.verification?.status, "passed");
			assert.equal(verdict.attempts, 0);
			assert.equal(result.continue, undefined);
			assert.equal(verdict.conditions.find((c) => c.kind === "verification")?.status, "clear");
			assert.ok(verdict.reasons.some((r) => r.code === "verification-passed"));
			assert.equal(host.execCalls.length, 1, "the gate ran the command once");
			assert.equal(host.execCalls[0]?.args[0], "-lc");
			assert.equal(host.execCalls[0]?.args[1], "node -e 'process.exit(0)'");

			const reportEntry = (result.entries as Array<{ type?: string; customType?: string; display?: boolean; content?: string }>)
				.find((e) => e.type === "custom_message" && e.customType === "orchestrator-gate-report");
			assert.ok(reportEntry, "emits a display-only orchestrator-gate-report custom_message");
			assert.equal(reportEntry?.display, true);
			assert.match(reportEntry?.content ?? "", /passed/i);

			// The next boundary sees the committed verdict: the passing run cleared
			// the edits, so it settles normally without running the command again.
			const settled = newHost(cwd, result.entries as Entry[]);
			const next = (await settled.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
			const nextVerdict = verdictOf(next);
			assert.equal(nextVerdict.decision, "report");
			assert.deepEqual(nextVerdict.blockedConditions, []);
			assert.equal(settled.execCalls.length, 0, "a verified run is not asked twice");
		},
	);
});

test("a failed verification blocks again until overridden, and the override is consumed", async () => {
	await withTempProject(
		{ version: 1, verification: { command: "node -e \"process.stderr.write('boom'); process.exit(1)\"", timeoutMs: 30_000 } },
		async (cwd) => {
			const host = newHost(cwd, editedBranch());
			const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
			const verdict = verdictOf(result);
			assert.equal(verdict.decision, "continue");
			assert.equal(verdict.verification?.status, "failed");
			assert.equal(verdict.verification?.exitCode, 1);
			assert.match(continuationOf(result), /boom/);

			// Unchanged evidence blocks again and spends another attempt; the command
			// is not re-run for evidence it already checked.
			const same = [...editedBranch(), ...(result.entries as Entry[])];
			const settled = newHost(cwd, same);
			const next = (await settled.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
			const nextVerdict = verdictOf(next);
			assert.equal(nextVerdict.decision, "continue");
			assert.equal(nextVerdict.attempts, 2);
			assert.equal(nextVerdict.verification?.status, "failed", "the last outcome is carried into the repeated block");
			assert.equal(settled.execCalls.length, 0, "the same evidence is not re-verified");

			// An override settles it without spending another attempt.
			const overridden = newHost(cwd, [...same, ...(next.entries as Entry[])]);
			await overridden.fire("session_start", {});
			await overridden.fire("input", { text: "/gate override ship the failure", source: "interactive" });
			const done = (await overridden.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
			assert.equal(done.continue, undefined);
			assert.equal(verdictOf(done).decision, "report");
			assert.equal(verdictOf(done).attempts, 2);
			assert.equal(verdictOf(done).override?.reason, "ship the failure");
		},
	);
});

test("fixing the same file re-runs verification instead of trusting the path set", async () => {
	// A path set alone cannot distinguish "failed on src/a.ts" from "edited
	// src/a.ts again after that failure"; the edit count in the evidence does.
	let runs = 0;
	const exec = async () => {
		runs++;
		return runs === 1
			? { code: 1, killed: false, truncated: false, stdout: "", stderr: "fail" }
			: { code: 0, killed: false, truncated: false, stdout: "ok", stderr: "" };
	};
	await withTempProject(
		{ version: 1, verification: { command: "node --test", timeoutMs: 30_000 } },
		async (cwd) => {
			const host = newHost(cwd, editedBranch(), exec);
			const first = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
			assert.equal(verdictOf(first).verification?.status, "failed");
			assert.equal(runs, 1);

			const fixedEdit = [assistantCall("e2", "edit", { path: "src/a.ts" }), toolResult("e2", "edit")];
			const fixed = newHost(cwd, [...editedBranch(), ...(first.entries as Entry[]), ...fixedEdit], exec);
			const second = (await fixed.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
			assert.equal(runs, 2, "the same file edited again is a new verification state");
			assert.equal(verdictOf(second).verification?.status, "passed");
			assert.equal(verdictOf(second).decision, "report");
			assert.equal(verdictOf(second).attempts, 1, "a passed verification spends no additional attempt");
		},
	);
});

test("an exhausted block budget does not switch verification off", async () => {
	const exec = async () => ({ code: 1, killed: false, truncated: false, stdout: "", stderr: "fail" });
	await withTempProject(
		{ version: 1, attemptCap: 1, verification: { command: "node --test", timeoutMs: 30_000 } },
		async (cwd) => {
			const host = newHost(cwd, editedBranch(), exec);
			const first = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
			assert.equal(verdictOf(first).attempts, 1);
			assert.equal(host.execCalls.length, 1);

			const newEdit = [assistantCall("e2", "edit", { path: "src/b.ts" }), toolResult("e2", "edit")];
			const afterCap = newHost(cwd, [...editedBranch(), ...(first.entries as Entry[]), ...newEdit], exec);
			const report = (await afterCap.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
			assert.equal(verdictOf(report).decision, "report", "the cap settles the run");
			assert.equal(afterCap.execCalls.length, 1, "but a new verification state is still checked");
		},
	);
});

test("a verification command that exceeds its timeout is reported as failed-open and the run settles", async () => {
	await withTempProject(
		{ version: 1, verification: { command: 'node -e "setTimeout(() => {}, 5000)"', timeoutMs: 150 } },
		async (cwd) => {
			const host = newHost(cwd, editedBranch());
			const startedAt = Date.now();
			const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
			const elapsed = Date.now() - startedAt;
			const verdict = verdictOf(result);

			assert.equal(verdict.decision, "report", "a timeout must settle, not block");
			assert.equal(result.continue, undefined);
			assert.equal(verdict.verification?.status, "timed-out");
			assert.equal(verdict.verification?.killed, true);
			assert.ok(verdict.reasons.some((reason) => reason.code === "verification-fail-open"));
			assert.ok(
				verdict.conditions.some((condition) => condition.kind === "verification" && condition.status === "unknown"),
				"the timeout is visible in the verdict",
			);
			assert.equal(verdict.attempts, 0, "a fail-open settlement spends no attempt");
			assert.ok(elapsed < 4_000, `the session must not wait for the command (took ${elapsed} ms)`);

			// The session is still usable: the next boundary evaluates again, `/gate`
			// answers, and a tool call is not blocked by anything left behind.
			await host.fire("turn_start", { turnIndex: 1 });
			assert.equal(await host.fire("tool_call", { toolName: "bash", input: { command: "pwd" } }), undefined);
			const again = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
			assert.equal(verdictOf(again).decision, "report");
			await host.fire("input", { text: "/gate", source: "interactive" });
			assert.match(String(host.messages.at(-1)?.message.content ?? ""), /timed-out|terminated/);
		},
	);
});

test("a verification command the host cannot run is reported as unavailable and settles", async () => {
	await withTempProject(
		{ version: 1, verification: { command: "npm test", timeoutMs: 5_000 } },
		async (cwd) => {
			const host = newHost(cwd, editedBranch(), async () => {
				throw new Error("spawn bash ENOENT");
			});
			const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
			const verdict = verdictOf(result);
			assert.equal(verdict.decision, "report");
			assert.equal(verdict.verification?.status, "unavailable");
			assert.match(verdict.verification?.summary ?? "", /ENOENT/);
		},
	);
});

test("the command is not run when the run made no edits, and not in a child session", async () => {
	await withTempProject(
		{ version: 1, verification: { command: "node -e 'process.exit(0)'", timeoutMs: 30_000 } },
		async (cwd) => {
			const clean = newHost(cwd, []);
			const cleanResult = (await clean.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
			assert.equal(verdictOf(cleanResult).decision, "report");
			assert.equal(clean.execCalls.length, 0, "no edits, nothing to verify");

			// The worker role is a process-level fact resolved at module load; the
			// factory seam is how a test drives it without mutating this process's
			// environment after load (the bug the role module fixes).
			const child = newHost(cwd, editedBranch(), async () => {
				throw new Error("a child must run no verification command");
			}, "worker");
			const childResult = (await child.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
			const verdict = verdictOf(childResult);
			assert.equal(verdict.scope, "child");
			assert.equal(verdict.decision, "report");
			assert.equal(child.execCalls.length, 0, "a child runs no command and blocks nothing");
			assert.ok(verdict.reasons.some((reason) => reason.code === "blocking-suppressed"));
		},
	);
});

test("a configured command that swallows failures is reported weak-command and the run settles", async () => {
	await withTempProject(
		{ version: 1, verification: { command: "node --test || true", timeoutMs: 30_000 } },
		async (cwd) => {
			const host = newHost(cwd, editedBranch(), async () => execResult({ stdout: "pass 3" }));
			const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
			const verdict = verdictOf(result);
			assert.equal(verdict.verification?.status, "weak-command");
			assert.match(verdict.verification?.summary ?? "", /\|\| true/, "the construct is named");
			assert.equal(verdict.decision, "report", "a weak command fails open");
			assert.equal(result.continue, undefined);
			assert.equal(verdict.attempts, 0, "a fail-open settlement spends no attempt");
			assert.ok(verdict.reasons.some((reason) => reason.code === "verification-fail-open"));
			assert.ok(
				verdict.conditions.some((condition) => condition.kind === "verification" && condition.status === "unknown"),
				"the weak command is visible in the verdict",
			);
		},
	);
});

test("a configured run whose output reports zero tests is inconclusive and the run settles", async () => {
	await withTempProject(
		{ version: 1, verification: { command: "node --test", timeoutMs: 30_000 } },
		async (cwd) => {
			const host = newHost(cwd, editedBranch(), async () => execResult({ stdout: "0 passing" }));
			const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
			const verdict = verdictOf(result);
			assert.equal(verdict.verification?.status, "inconclusive");
			assert.match(verdict.verification?.summary ?? "", /0 passing/, "the indicator is named");
			assert.equal(verdict.decision, "report", "a zero-test run fails open");
			assert.equal(verdict.attempts, 0);
			assert.ok(verdict.reasons.some((reason) => reason.code === "verification-fail-open"));
		},
	);
});

test("a model-run command clears edits only when its evidence is a real pass", async () => {
	const config = { version: 1, verification: { command: "node --test", timeoutMs: 30_000 } };
	await withTempProject(config, async (cwd) => {
		// The model ran the configured command and its output says zero tests ran:
		// nobody read it, so the edits stay open and the gate runs the command.
		const zeroTests = [
			...editedBranch(),
			assistantCall("b1", "bash", { command: "node --test" }),
			toolResult("b1", "bash", { text: "0 passing" }),
		];
		const host = newHost(cwd, zeroTests, async () => execResult({ stdout: "pass 3" }));
		const result = (await host.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
		assert.equal(host.execCalls.length, 1, "an inconclusive model run does not clear the edits");
		const verdict = verdictOf(result);
		assert.equal(verdict.verification?.status, "passed", "the gate's own run is the evidence");
		assert.equal(verdict.decision, "report");

		// A real pass is trusted: the gate does not run the command again.
		const realPass = [
			...editedBranch(),
			assistantCall("b2", "bash", { command: "node --test" }),
			toolResult("b2", "bash", { text: "pass 3" }),
		];
		const trusted = newHost(cwd, realPass, async () => execResult({ stdout: "pass 3" }));
		const settled = (await trusted.fire("agent_before_settle", boundaryEvent())) as BoundaryProposal;
		assert.equal(trusted.execCalls.length, 0, "a real model-run pass clears the edits");
		assert.equal(verdictOf(settled).verification, null);
		assert.equal(verdictOf(settled).decision, "report");
	});
});

// --- W3-R2: controlled strict verifier --------------------------------------

const strictGit = (repo: string, ...args: string[]) =>
	execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function createStrictFixture(root: string) {
	const repo = path.join(root, "repo");
	await mkdir(repo, { recursive: true });
	strictGit(repo, "init", "-q");
	strictGit(repo, "config", "user.email", "test@example.com");
	strictGit(repo, "config", "user.name", "Test");
	await writeFile(path.join(repo, "base.txt"), "base\n");
	strictGit(repo, "add", ".");
	strictGit(repo, "commit", "-qm", "base");
	const base = strictGit(repo, "rev-parse", "HEAD");
	await writeFile(path.join(repo, "feature.txt"), "feature\n");
	await writeFile(
		path.join(repo, "check.test.mjs"),
		'import { test } from "node:test";\nimport { readFileSync } from "node:fs";\n' +
			'test("feature replayed", () => { readFileSync("feature.txt", "utf8"); });\n' +
			'test("base present", () => { readFileSync("base.txt", "utf8"); });\n',
	);
	return { repo, base, snapshot: captureCandidate(repo, base, "policy-v1") };
}

function nodePrintingTests(tests: number, lines = true): string {
	return lines
		? `# tests ${tests}\n# pass ${tests}\n# fail 0\n`
		: `pass ${tests}\n`;
}

test("R2: strict verifier validates declared checks and rejects undeclared or arbitrary reviewer requests", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "strict-request-"));
	try {
		const { repo, snapshot } = await createStrictFixture(root);
		const config: StrictVerifierConfig = {
			version: 1,
			checks: {
				unit: {
					executable: "node",
					args: ["-e", `console.log(${JSON.stringify(nodePrintingTests(1))})`],
					timeoutMs: 5_000,
					maxOutputBytes: 4_096,
					expectedTests: 1,
				},
			},
		};
		assert.throws(() => validateStrictVerifierConfig({ version: 1, checks: {} }), /check/i);
		assert.throws(
			() => validateStrictVerifierConfig({ version: 1, checks: { "bad name": config.checks.unit } }),
			/check/i,
		);
		assert.throws(
			() => validateStrictVerifierConfig({
				version: 1,
				checks: { unit: { ...config.checks.unit, expectedTests: 0 } },
			}),
			/expectedTests/i,
		);
		assert.throws(
			() => validateStrictVerifierConfig({
				version: 1,
				checks: { unit: { ...config.checks.unit, timeoutMs: 10 * 60 * 1000 + 1 } },
			}),
			/timeout/i,
		);
		assert.throws(
			() => validateStrictVerifierConfig({
				version: 1,
				checks: { unit: { ...config.checks.unit, executable: "../escape" } },
			}),
			/executable/i,
		);
		assert.throws(
			() => validateStrictVerifierConfig({
				version: 1,
				checks: { unit: { ...config.checks.unit, cwd: "../escape" } },
			}),
			/cwd/i,
		);
		assert.throws(
			() => validateStrictVerifierConfig({
				version: 1,
				checks: { unit: { ...config.checks.unit, testCountPattern: "(" } },
			}),
			/pattern/i,
		);

		const controller = createStrictVerifier({ sourceRepo: repo, snapshot, config });
		assert.deepEqual(controller.checks, ["unit"]);
		assert.equal(controller.candidateId, snapshot.id);
		assert.equal(controller.configDigest, validateStrictVerifierConfig(config).digest);
		assert.match(controller.configDigest, /^[0-9a-f]{64}$/);

		await assert.rejects(controller.runCheck("not-declared"), /undeclared|declared/i);
		await assert.rejects(
			controller.runCheck({ check: "unit", command: "id" } as never),
			/named checks|only/i,
		);
		await assert.rejects(
			controller.runCheck({ check: "unit", candidateId: "0".repeat(64) }),
			/candidate/i,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("R2: a declared check runs against a disposable replay with full attestation digests", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "strict-pass-"));
	const workRoot = path.join(root, "work");
	try {
		await mkdir(workRoot);
		const { repo, snapshot } = await createStrictFixture(root);
		const config: StrictVerifierConfig = {
			version: 1,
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
		const controller = createStrictVerifier({ sourceRepo: repo, snapshot, config, workRoot });
		const attestation = await controller.runCheck({ check: "unit", candidateId: snapshot.id });

		assert.equal(attestation.kind, "strict-verification-attestation");
		assert.equal(attestation.version, 1);
		assert.equal(attestation.check, "unit");
		assert.equal(attestation.status, "passed");
		assert.equal(attestation.reason, "ok");
		assert.equal(attestation.executed, true);
		assert.equal(attestation.exitCode, 0);
		assert.equal(attestation.timedOut, false);
		assert.equal(attestation.truncated, false);
		assert.equal(attestation.expectedTests, 2);
		assert.equal(attestation.observedTests, 2);
		assert.equal(attestation.candidateId, snapshot.id);
		assert.equal(attestation.candidateBase, snapshot.base);
		assert.equal(attestation.candidateHead, snapshot.head);
		assert.equal(attestation.policyDigest, snapshot.policyDigest);
		assert.equal(attestation.configDigest, controller.configDigest);
		assert.equal(attestation.envDigest, STRICT_ENV_DIGEST);
		assert.match(attestation.commandDigest, /^[0-9a-f]{64}$/);
		assert.match(attestation.outputDigest, /^[0-9a-f]{64}$/);
		assert.match(attestation.resultDigest, /^[0-9a-f]{64}$/);
		assert.equal(attestation.resultDigest, strictAttestationDigest(attestation));
		assert.equal(verifyStrictAttestation(attestation), true);
		assert.equal(verifyStrictAttestation({ ...attestation, status: "unverified" }), false);
		assert.notEqual(strictAttestationDigest({ ...attestation, status: "unverified" }), attestation.resultDigest);
		assert.deepEqual(attestation.isolation, {
			available: true,
			mechanism: "bwrap",
			hostWorkspaceAccess: "none",
			hostStoreAccess: "none",
			network: "unshared",
		});
		assert.match(attestation.outputExcerpt, /pass\s+2/i);
		assert.ok(Buffer.byteLength(attestation.outputExcerpt, "utf8") <= 2_048);

		// The retained source candidate is unchanged and the disposable copy is removed.
		assert.equal(captureCandidate(repo, snapshot.base, snapshot.policyDigest).id, snapshot.id);
		assert.deepEqual(await readdir(workRoot), []);
		assert.equal(await readFile(path.join(repo, "feature.txt"), "utf8"), "feature\n");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("R2: exact expected test counts, zero tests, non-zero exits, weak commands and patterns are unverified", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "strict-counts-"));
	try {
		const { repo, snapshot } = await createStrictFixture(root);
		const nodeCheck = (name: string, script: string, extra: Record<string, unknown> = {}) => ({
			executable: "node",
			args: ["-e", script],
			timeoutMs: 5_000,
			maxOutputBytes: 4_096,
			expectedTests: 1,
			...extra,
		});
		const config: StrictVerifierConfig = {
			version: 1,
			checks: {
				mismatch: nodeCheck("mismatch", `console.log(${JSON.stringify(nodePrintingTests(2))})`, { expectedTests: 3 }),
				missing: nodeCheck("missing", 'console.log("ok")'),
				zero: nodeCheck("zero", 'console.log("0 passing")'),
				nonzero: nodeCheck("nonzero", `console.log(${JSON.stringify(nodePrintingTests(1))}); process.exit(4)`),
				weak: {
					executable: "bash",
					args: ["-lc", "echo '# tests 1'; echo '# pass 1'; echo '# fail 0'; true"],
					timeoutMs: 5_000,
					maxOutputBytes: 4_096,
					expectedTests: 1,
				},
				pattern: nodeCheck(
					"pattern",
					`console.log(${JSON.stringify(nodePrintingTests(1))})`,
					{ successPattern: "ALL GREEN" },
				),
				custom: nodeCheck("custom", 'console.log("RESULT 1")', { testCountPattern: "RESULT (\\d+)" }),
			},
		};
		const controller = createStrictVerifier({ sourceRepo: repo, snapshot, config });
		const cases = [
			["mismatch", "expected-tests-mismatch", 2],
			["missing", "missing-expected-tests", null],
			["zero", "inconclusive", 0],
			["nonzero", "non-zero-exit", 1],
			["weak", "weak-command", 1],
			["pattern", "success-pattern-mismatch", 1],
		] as const;
		for (const [check, reason, observed] of cases) {
			const attestation = await controller.runCheck(check);
			assert.equal(attestation.status, "unverified", check);
			assert.equal(attestation.reason, reason, check);
			assert.equal(attestation.observedTests, observed, check);
			assert.equal(attestation.resultDigest, strictAttestationDigest(attestation), check);
		}
		const custom = await controller.runCheck("custom");
		assert.equal(custom.status, "passed");
		assert.equal(custom.observedTests, 1);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("R2: timeout and output bounds kill the check and stay unverified", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "strict-bounds-"));
	try {
		const { repo, snapshot } = await createStrictFixture(root);
		const config: StrictVerifierConfig = {
			version: 1,
			checks: {
				slow: {
					executable: "node",
					args: ["-e", "setTimeout(() => {}, 60_000)"],
					timeoutMs: 250,
					maxOutputBytes: 4_096,
					expectedTests: 1,
				},
				flood: {
					executable: "node",
					args: ["-e", "process.stdout.write('x'.repeat(200000))"],
					timeoutMs: 5_000,
					maxOutputBytes: 512,
					expectedTests: 1,
				},
			},
		};
		const controller = createStrictVerifier({ sourceRepo: repo, snapshot, config });

		const started = Date.now();
		const slow = await controller.runCheck("slow");
		assert.ok(Date.now() - started < 5_000, "the timed-out process is killed promptly");
		assert.equal(slow.status, "unverified");
		assert.equal(slow.reason, "timed-out");
		assert.equal(slow.timedOut, true);
		assert.equal(slow.executed, true);

		const flood = await controller.runCheck("flood");
		assert.equal(flood.status, "unverified");
		assert.equal(flood.reason, "truncated");
		assert.equal(flood.truncated, true);
		assert.ok(Buffer.byteLength(flood.outputExcerpt, "utf8") <= 512);
		assert.match(flood.outputDigest, /^[0-9a-f]{64}$/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("R2: isolated check gets no credentials, no host workspace/store access, and redacts excerpts", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "strict-isolation-"));
	try {
		const { repo, base, snapshot } = await createStrictFixture(root);
		const store = path.join(root, "store");
		await mkdir(store);
		const storeFile = path.join(store, "artifact.txt");
		await writeFile(storeFile, "trusted-store-secret\n");
		const sourceFile = path.join(repo, "base.txt");
		await symlink(storeFile, path.join(repo, "escape-link"));
		const withLink = captureCandidate(repo, base, "policy-v1");

		const previousSecret = process.env.STRICT_VERIFIER_TEST_SECRET;
		process.env.STRICT_VERIFIER_TEST_SECRET = "ambient-secret-value-123";
		try {
			const probe = [
				'const fs = require("fs");',
				"const paths = process.argv.slice(1);",
				'const expected = "HOME,LANG,LC_ALL,PATH,PWD,TMPDIR";',
				'const keys = Object.keys(process.env).sort().join(",");',
				'let failed = process.env.STRICT_VERIFIER_TEST_SECRET !== undefined || keys !== expected || process.cwd() !== "/workspace";',
				"for (const p of paths) { try { fs.readFileSync(p); failed = true; } catch {} }",
				`try { fs.writeFileSync(${JSON.stringify(sourceFile)}, "mutated\\n"); failed = true; } catch {}`,
				'try { fs.readFileSync("escape-link"); failed = true; } catch {}',
				'if (fs.readFileSync("base.txt", "utf8") !== "base\\n") failed = true;',
				'if (failed) { console.error("ISOLATION_FAIL", keys, process.cwd()); process.exit(3); }',
				`console.log(${JSON.stringify(nodePrintingTests(1))});`,
			].join("\n");
			const config: StrictVerifierConfig = {
				version: 1,
				checks: {
					probe: {
						executable: "node",
						args: ["-e", probe, sourceFile, storeFile],
						timeoutMs: 10_000,
						maxOutputBytes: 8_192,
						expectedTests: 1,
					},
					redacted: {
						executable: "node",
						args: [
							"-e",
							'console.log("token=super-secret-token-12345"); console.log("# tests 1\\n# pass 1\\n# fail 0");',
						],
						timeoutMs: 10_000,
						maxOutputBytes: 8_192,
						expectedTests: 1,
					},
				},
			};
			const controller = createStrictVerifier({ sourceRepo: repo, snapshot: withLink, config });
			const result = await controller.runCheck("probe");
			assert.equal(result.status, "passed", `${result.reason}: ${result.outputExcerpt}`);
			assert.equal(result.observedTests, 1);
			assert.equal(await readFile(sourceFile, "utf8"), "base\n");
			assert.equal(await readFile(storeFile, "utf8"), "trusted-store-secret\n");
			assert.equal(captureCandidate(repo, base, "policy-v1").id, withLink.id);

			const redacted = await controller.runCheck("redacted");
			assert.equal(redacted.status, "passed");
			assert.match(redacted.outputExcerpt, /\[redacted\]/);
			assert.doesNotMatch(redacted.outputExcerpt, /super-secret-token-12345/);
		} finally {
			if (previousSecret === undefined) delete process.env.STRICT_VERIFIER_TEST_SECRET;
			else process.env.STRICT_VERIFIER_TEST_SECRET = previousSecret;
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("R2: unavailable isolation and stale candidates fail closed without executing", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "strict-unavailable-"));
	try {
		const { repo, base, snapshot } = await createStrictFixture(root);
		const config: StrictVerifierConfig = {
			version: 1,
			checks: {
				unit: {
					executable: "node",
					args: ["-e", `console.log(${JSON.stringify(nodePrintingTests(1))})`],
					timeoutMs: 5_000,
					maxOutputBytes: 4_096,
					expectedTests: 1,
				},
			},
		};
		const unavailable = createStrictVerifier({
			sourceRepo: repo,
			snapshot,
			config,
			isolationBinary: path.join(root, "missing-bwrap"),
		});
		const result = await unavailable.runCheck("unit");
		assert.equal(result.status, "unverified");
		assert.equal(result.reason, "isolation-unavailable");
		assert.equal(result.executed, false);
		assert.equal(result.isolation?.available, false);
		assert.equal(result.isolation?.mechanism, "unavailable");
		assert.ok(result.isolation && "detail" in result.isolation && result.isolation.detail.length > 0);
		assert.equal(result.exitCode, null);

		// A later edit makes the snapshot stale; the controller refuses before execution.
		await writeFile(path.join(repo, "feature.txt"), "changed-after-snapshot\n");
		assert.notEqual(captureCandidate(repo, base, "policy-v1").id, snapshot.id);
		const stale = createStrictVerifier({ sourceRepo: repo, snapshot, config });
		const staleResult = await stale.runCheck("unit");
		assert.equal(staleResult.status, "unverified");
		assert.equal(staleResult.reason, "candidate-changed");
		assert.equal(staleResult.executed, false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
