import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";

import { startRpcWorker, type CleanupCompleteInfo, type RpcSettledPayload } from "../../rpc-supervisor.ts";
import { FakeRpcChild } from "../support/rpc-harness.ts";
import { waitFor } from "../helpers.ts";
import { withHarness } from "../support/lifecycle-harness.ts";

interface FakeProcess {
	pgrp: number;
	starttime?: number;
}

interface CapturedSignal {
	pid: number;
	signal: NodeJS.Signals;
}

interface FakeProcessHost {
	procs: Map<number, FakeProcess>;
	signals: CapturedSignal[];
	host: {
		readIdentity(pid: number): FakeProcess | undefined;
		listGroupMembers(pgid: number): number[];
		signal(pid: number, signal: NodeJS.Signals): void;
	};
	onSignal?: (pid: number, signal: NodeJS.Signals, procs: Map<number, FakeProcess>) => void;
}

function createFakeProcessHost(initial: Array<[number, FakeProcess]>): FakeProcessHost {
	const procs = new Map(initial);
	const signals: CapturedSignal[] = [];
	const fake: FakeProcessHost = {
		procs,
		signals,
		host: {
			readIdentity(pid: number) {
				const current = procs.get(pid);
				return current ? { ...current } : undefined;
			},
			listGroupMembers(pgid: number) {
				return [...procs.entries()].filter(([, proc]) => proc.pgrp === pgid).map(([pid]) => pid);
			},
			signal(pid: number, signal: NodeJS.Signals) {
				const current = procs.get(pid);
				if (!current) {
					const error = new Error(`ESRCH ${pid}`) as NodeJS.ErrnoException;
					error.code = "ESRCH";
					throw error;
				}
				signals.push({ pid, signal });
				fake.onSignal?.(pid, signal, procs);
			},
		},
	};
	return fake;
}

const LEADER_PID = 51_001;
const DESCENDANT_PID = 51_002;
const UNVERIFIED_PID = 51_003;
const SENTINEL_PID = 51_999;
const GRACE_MS = 40;

function defaultProcesses(): Array<[number, FakeProcess]> {
	return [
		[LEADER_PID, { pgrp: LEADER_PID, starttime: 100 }],
		[DESCENDANT_PID, { pgrp: LEADER_PID, starttime: 101 }],
		[SENTINEL_PID, { pgrp: SENTINEL_PID, starttime: 50 }],
	];
}

interface CleanupIssue {
	runId: string;
	phase: string;
	reason: string;
	signal?: NodeJS.Signals;
	pids?: number[];
}

async function withWorker(
	t: TestContext,
	options: {
		autoRespondAbort?: boolean;
		maxTurns?: number;
		configureHost?: (host: FakeProcessHost) => void;
	},
	fn: (ctx: {
		dir: string;
		child: FakeRpcChild;
		fakeHost: FakeProcessHost;
		issues: CleanupIssue[];
		completions: CleanupCompleteInfo[];
		settled: RpcSettledPayload[];
		handle: ReturnType<typeof startRpcWorker>;
	}) => Promise<void>,
): Promise<void> {
	const dir = await mkdtemp(path.join(os.tmpdir(), "retro-04-termination-"));
	const fakeHost = createFakeProcessHost(defaultProcesses());
	options.configureHost?.(fakeHost);
	const child = new FakeRpcChild({ autoRespondAbort: options.autoRespondAbort ?? true });
	child.pid = LEADER_PID;
	const issues: CleanupIssue[] = [];
	const completions: CleanupCompleteInfo[] = [];
	const settled: RpcSettledPayload[] = [];
	const keepAlive = setInterval(() => {}, 1_000);
	keepAlive.unref?.();
	try {
		const handle = startRpcWorker({
			runId: "retro-04-run",
			runDir: dir,
			command: "fake-pi",
			args: ["--mode", "rpc"],
			cwd: dir,
			env: {},
			initialPrompt: "go",
			...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
			spawnRpc: () => child,
			detachedProcessGroup: true,
			processHost: fakeHost.host,
			terminateGraceMs: GRACE_MS,
			onSettled: (payload) => {
				settled.push(payload);
			},
			onCleanupIncomplete: (issue) => {
				issues.push(issue);
			},
			onCleanupComplete: (info) => {
				completions.push(info);
			},
		});
		await waitFor(() => child.commands.length >= 2, 2_000);
		await fn({ dir, child, fakeHost, issues, completions, settled, handle });
	} finally {
		child.exitWith(0);
		clearInterval(keepAlive);
		await rm(dir, { recursive: true, force: true });
	}
}

function replaceGroupIdentity(fakeHost: FakeProcessHost): void {
	fakeHost.procs.delete(DESCENDANT_PID);
	fakeHost.procs.set(LEADER_PID, { pgrp: LEADER_PID, starttime: 900 });
	fakeHost.procs.set(LEADER_PID + 100, { pgrp: LEADER_PID, starttime: 901 });
}

function assertNoReplacementSignals(fakeHost: FakeProcessHost): void {
	const replacementSignals = fakeHost.signals.filter(
		(entry) => entry.pid === LEADER_PID || entry.pid === LEADER_PID + 100,
	);
	assert.equal(
		replacementSignals.filter((entry) => entry.signal === "SIGKILL").length,
		0,
		`replacement identity/group was signaled: ${JSON.stringify(replacementSignals)}`,
	);
	assert.equal(
		fakeHost.signals.some((entry) => entry.pid === SENTINEL_PID),
		false,
		`unrelated sentinel received a signal: ${JSON.stringify(fakeHost.signals)}`,
	);
}

test("retro-04 cancel: identity change before grace expiry never SIGKILLs the replacement", async (t) => {
	await withWorker(t, {}, async ({ child, fakeHost, issues, handle }) => {
		await handle.cancel();
		await waitFor(() => fakeHost.signals.some((entry) => entry.signal === "SIGTERM"), 2_000);
		assert.equal(
			fakeHost.signals.some((entry) => entry.pid === SENTINEL_PID),
			false,
			"initial termination must not signal the unrelated sentinel",
		);

		replaceGroupIdentity(fakeHost);
		await new Promise((resolve) => setTimeout(resolve, GRACE_MS * 4));

		assertNoReplacementSignals(fakeHost);
		assert.ok(issues.length > 0, "identity-change cleanup must be surfaced, not claimed as success");
		assert.match(issues[0]!.reason, /identity|ownership/i);
		child.exitWith(0);
	});
});

test("retro-04 cancel: leader identity replacement still kills verified descendants and reports incomplete", async (t) => {
	await withWorker(t, {}, async ({ child, fakeHost, issues, handle }) => {
		await handle.cancel();
		await waitFor(() => fakeHost.signals.some((entry) => entry.signal === "SIGTERM"), 2_000);
		const beforeReplacement = fakeHost.signals.length;

		// The leader pid is reused by a new process group while the captured
		// descendant retains its verified pid/pgrp/starttime.
		fakeHost.procs.set(LEADER_PID, { pgrp: LEADER_PID, starttime: 900 });
		fakeHost.procs.set(LEADER_PID + 100, { pgrp: LEADER_PID, starttime: 901 });
		await waitFor(
			() =>
				fakeHost.signals.some(
					(entry) => entry.pid === DESCENDANT_PID && entry.signal === "SIGKILL",
				),
			2_000,
		);

		const afterReplacement = fakeHost.signals.slice(beforeReplacement);
		assert.equal(
			afterReplacement.some((entry) => entry.pid === LEADER_PID || entry.pid === LEADER_PID + 100),
			false,
			`replacement leader/group was signaled: ${JSON.stringify(afterReplacement)}`,
		);
		assert.equal(
			afterReplacement.some((entry) => entry.pid === SENTINEL_PID),
			false,
			"unrelated sentinel received a signal",
		);
		assert.ok(issues.length > 0, "leader identity loss must still surface incomplete cleanup");
		assert.match(issues[0]!.reason, /identity|ownership/i);
		child.exitWith(0);
	});
});

test("retro-04 cancel: an unverified group member does not suppress cleanup of verified owners", async (t) => {
	await withWorker(
		t,
		{
			configureHost: (host) => {
				host.procs.set(UNVERIFIED_PID, { pgrp: LEADER_PID });
			},
		},
		async ({ child, fakeHost, issues, handle }) => {
			await handle.cancel();
			await waitFor(
				() =>
					fakeHost.signals.some(
						(entry) => entry.pid === DESCENDANT_PID && entry.signal === "SIGTERM",
					),
				2_000,
			);
			assert.ok(
				fakeHost.signals.some((entry) => entry.pid === LEADER_PID && entry.signal === "SIGTERM"),
				"verified leader is still cleaned up despite an unrelated unverifiable group member",
			);
			assert.equal(
				fakeHost.signals.some((entry) => entry.pid === UNVERIFIED_PID),
				false,
				"unverifiable group member must never be signaled",
			);
			assert.equal(fakeHost.signals.some((entry) => entry.pid === SENTINEL_PID), false);
			assert.ok(issues.length > 0, "unverifiable member must be surfaced as incomplete cleanup");
			assert.match(issues[0]!.reason, /identity|start time|ownership/i);
			child.exitWith(0);
		},
	);
});

test("retro-04 cancel: verified descendants are still killed after the leader exits", async (t) => {
	await withWorker(
		t,
		{
			configureHost: (host) => {
				host.onSignal = (pid, signal, procs) => {
					if (pid === LEADER_PID && signal === "SIGTERM") {
						procs.delete(LEADER_PID);
					}
				};
			},
		},
		async ({ child, fakeHost, issues, handle }) => {
			await handle.cancel();
			await waitFor(
				() =>
					fakeHost.signals.some(
						(entry) => entry.pid === DESCENDANT_PID && entry.signal === "SIGKILL",
					),
				2_000,
			);
			assert.equal(
				fakeHost.signals.some((entry) => entry.pid === SENTINEL_PID),
				false,
				"verified descendant cleanup must not touch the unrelated sentinel",
			);
			assert.deepEqual(issues, []);
			child.exitWith(0);
		},
	);
});

test("retro-04 cleanup completion waits for delayed SIGKILL of verified descendants", async (t) => {
	await withWorker(
		t,
		{
			configureHost: (host) => {
				host.onSignal = (_pid, signal, procs) => {
					if (signal === "SIGKILL") procs.delete(_pid);
				};
			},
		},
		async ({ child, fakeHost, completions, handle }) => {
			await handle.cancel();
			await waitFor(
				() => fakeHost.signals.some((entry) => entry.pid === DESCENDANT_PID && entry.signal === "SIGTERM"),
				2_000,
			);
			child.exitWith(0);
			assert.equal(completions.length, 0, "cleanup is not complete before the delayed SIGKILL runs");
			await waitFor(() => completions.length === 1, 2_000);
			assert.ok(
				fakeHost.signals.some((entry) => entry.pid === DESCENDANT_PID && entry.signal === "SIGKILL"),
				"verified descendant received the delayed SIGKILL before completion",
			);
			assert.equal(completions[0]!.incomplete, false);
			assert.deepEqual(completions[0]!.pids, []);
			assert.equal(fakeHost.signals.some((entry) => entry.pid === SENTINEL_PID), false);
			child.exitWith(0);
		},
	);
});

test("retro-04 failed interrupt: identity change before grace expiry never SIGKILLs the replacement", async (t) => {
	await withWorker(t, { autoRespondAbort: false }, async ({ child, fakeHost, issues, settled, handle }) => {
		const pending = handle.interrupt();
		await waitFor(() => fakeHost.signals.some((entry) => entry.signal === "SIGTERM"), 2_000);

		replaceGroupIdentity(fakeHost);
		await new Promise((resolve) => setTimeout(resolve, GRACE_MS * 4));
		await pending;

		assertNoReplacementSignals(fakeHost);
		assert.ok(issues.length > 0, "failed interrupt cleanup must surface incomplete ownership");
		assert.equal(settled.at(-1)?.status, "failed");
		child.exitWith(0);
	});
});

test("retro-04 turn limit: identity change before grace expiry never SIGKILLs the replacement", async (t) => {
	await withWorker(t, { autoRespondAbort: false, maxTurns: 1 }, async ({ child, fakeHost, issues, handle }) => {
		child.emitRecord({ type: "turn_start" });
		child.emitRecord({
			type: "turn_end",
			toolResults: [{ toolCallId: "t1" }],
			message: { role: "assistant", stopReason: "toolUse", content: [] },
		});
		await waitFor(() => fakeHost.signals.some((entry) => entry.signal === "SIGTERM"), 2_000);

		replaceGroupIdentity(fakeHost);
		await new Promise((resolve) => setTimeout(resolve, GRACE_MS * 4));

		assertNoReplacementSignals(fakeHost);
		assert.ok(issues.length > 0, "turn-limit cleanup must surface incomplete ownership");
		child.exitWith(0);
		void handle;
	});
});

test("retro-04 exit: identity change before grace expiry never SIGKILLs the replacement", async (t) => {
	await withWorker(t, {}, async ({ child, fakeHost, issues }) => {
		fakeHost.procs.delete(LEADER_PID);
		child.exitWith(1);
		await waitFor(
			() =>
				fakeHost.signals.some(
					(entry) => entry.pid === DESCENDANT_PID && entry.signal === "SIGTERM",
				),
			2_000,
		);
		assert.equal(
			fakeHost.signals.some((entry) => entry.pid === LEADER_PID),
			false,
			"exited leader identity must not be signaled",
		);

		replaceGroupIdentity(fakeHost);
		await new Promise((resolve) => setTimeout(resolve, GRACE_MS * 4));

		assertNoReplacementSignals(fakeHost);
		assert.ok(issues.length > 0, "exit cleanup must surface incomplete ownership");
		child.exitWith(1);
	});
});

test("retro-04 successful interrupt still reaps only verified descendants and keeps the worker", async (t) => {
	await withWorker(t, {}, async ({ child, fakeHost, issues, handle }) => {
		await handle.interrupt();
		await waitFor(
			() =>
				fakeHost.signals.some(
					(entry) => entry.pid === DESCENDANT_PID && entry.signal === "SIGKILL",
				),
			2_000,
		);

		assert.equal(
			fakeHost.signals.some((entry) => entry.pid === LEADER_PID),
			false,
			"successful interrupt must not signal the live worker",
		);
		assert.equal(
			fakeHost.signals.some((entry) => entry.pid === SENTINEL_PID),
			false,
			"successful interrupt must not signal the unrelated sentinel",
		);
		assert.equal(
			fakeHost.procs.has(LEADER_PID),
			true,
			"successful interrupt keeps the worker alive",
		);
		assert.deepEqual(issues, []);
		child.exitWith(0);
	});
});

test("retro-04 cancel: pgrp-only identities without start time are never signaled and surface incomplete cleanup", async (t) => {
	await withWorker(
		t,
		{
			configureHost: (host) => {
				host.procs.clear();
				host.procs.set(LEADER_PID, { pgrp: LEADER_PID });
				host.procs.set(DESCENDANT_PID, { pgrp: LEADER_PID });
				host.procs.set(SENTINEL_PID, { pgrp: SENTINEL_PID });
			},
		},
		async ({ child, fakeHost, issues, handle }) => {
			await handle.cancel();
			await new Promise((resolve) => setTimeout(resolve, GRACE_MS * 2));

			assert.deepEqual(
				fakeHost.signals,
				[],
				"process-group membership without verified start time is not ownership",
			);
			assert.ok(issues.length > 0, "unverifiable ownership must be surfaced as incomplete cleanup");
			assert.match(issues[0]!.reason, /identity|start time|ownership/i);
			child.exitWith(0);
		},
	);
});

test("retro-04 exit: unverifiable leader identity surfaces incomplete cleanup instead of skipping silently", async (t) => {
	await withWorker(
		t,
		{
			configureHost: (host) => {
				host.procs.clear();
				host.procs.set(DESCENDANT_PID, { pgrp: LEADER_PID, starttime: 101 });
				host.procs.set(SENTINEL_PID, { pgrp: SENTINEL_PID, starttime: 50 });
			},
		},
		async ({ child, fakeHost, issues }) => {
			child.exitWith(1);
			await waitFor(() => issues.length > 0, 2_000);

			assert.equal(fakeHost.signals.some((entry) => entry.pid === SENTINEL_PID), false);
			assert.match(issues[0]!.reason, /identity|ownership/i);
		},
	);
});

test("retro-04 cancel: an unverified group member blocks signaling and is surfaced as incomplete", async (t) => {
	await withWorker(
		t,
		{
			configureHost: (host) => {
				host.procs.set(DESCENDANT_PID, { pgrp: LEADER_PID });
			},
		},
		async ({ child, fakeHost, issues, handle }) => {
			await handle.cancel();
			await new Promise((resolve) => setTimeout(resolve, GRACE_MS * 2));

			assert.equal(
				fakeHost.signals.some((entry) => entry.pid === DESCENDANT_PID),
				false,
				"group member without a start time must not be signaled",
			);
			assert.equal(
				fakeHost.signals.some((entry) => entry.pid === SENTINEL_PID),
				false,
				"unrelated sentinel must not be signaled",
			);
			assert.ok(issues.length > 0, "unverified group member must produce visible incomplete cleanup");
			assert.match(issues[0]!.reason, /identity|start time|ownership/i);
			child.exitWith(0);
		},
	);
});

test("retro-04 production: incomplete cleanup surfaces a visible warning to the parent", async () => {
	const fakeHost = createFakeProcessHost([]);
	await withHarness(
		{
			extensionDeps: {
				detachedProcessGroup: true,
				processHost: fakeHost.host,
			},
			onSpawnRpc: (_options, child) => {
				// A process-group-only identity without a start time cannot be owned.
				fakeHost.procs.set(child.pid, { pgrp: child.pid });
				return child;
			},
		},
		async (h) => {
			const run = (await h.call("subagent", { task: "surface incomplete cleanup" })).details as unknown as {
				id: string;
			};
			const child = await h.waitForChild(run.id);
			try {
				await h.call("subagent_cancel", { id: run.id });
				await waitFor(
					() =>
						h.notifications.some(
							(entry) => entry.type === "warning" && /cleanup incomplete/i.test(entry.message),
						),
					2_000,
				);
				const warning = h.notifications.find(
					(entry) => entry.type === "warning" && /cleanup incomplete/i.test(entry.message),
				);
				assert.ok(warning, "production must forward cleanup failures to the parent UI");
				assert.ok(warning.message.includes(run.id), "warning identifies the affected run");
				assert.match(warning.message, /terminate/);
				assert.match(warning.message, /identity|start time|ownership/i);
				await waitFor(async () => {
					const stored = (await h.readRuns()).find((entry) => entry.id === run.id);
					return (stored?.cleanupIncomplete?.length ?? 0) > 0;
				}, 2_000);
				const stored = (await h.readRuns()).find((entry) => entry.id === run.id);
				assert.ok(stored?.cleanupIncomplete?.length, "persisted run status includes cleanup diagnostics");
				assert.equal(stored?.cleanupIncomplete?.[0]?.phase, "terminate");
			} finally {
				child.exitWith(0);
			}
		},
	);
});

test("retro-04 close: descendant identity loss during verification is published and never reported as clean success", async (t) => {
	await withWorker(t, {}, async ({ child, fakeHost, issues, completions, handle }) => {
		await handle.cancel();
		await waitFor(() => fakeHost.signals.some((entry) => entry.signal === "SIGTERM"), 2_000);

		// The worker exits and the captured descendant pid is reused by a new process
		// before the supervisor verifies the live owned set.
		fakeHost.procs.delete(LEADER_PID);
		fakeHost.procs.set(DESCENDANT_PID, { pgrp: LEADER_PID, starttime: 999 });
		child.exitWith(0);

		await waitFor(() => completions.length === 1, 2_000);
		assert.ok(issues.length > 0, "identity loss must be published as incomplete cleanup");
		assert.match(issues[0]!.reason, /identity|ownership/i);
		assert.equal(
			completions[0]!.incomplete,
			true,
			"cleanup must not report success after losing descendant identity",
		);
		assert.ok(
			completions[0]!.pids.includes(DESCENDANT_PID),
			`incomplete completion must identify the lost descendant: ${JSON.stringify(completions[0])}`,
		);
	});
});
