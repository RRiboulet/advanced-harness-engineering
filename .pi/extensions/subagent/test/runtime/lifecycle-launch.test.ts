// Launch, queueing and the parent's management tools: `subagent` itself,
// `subagent_status` (list, one run, the pane budget), `subagent_cancel` and
// `subagent_clean`.
//
// This is the front door of the extension and the only surface a model can
// reach without a live run, so the assertions are about what the tool says and
// what tmux command it produced. The two harness self-checks stay here because
// they guard the fake this whole directory drives: a harness that quietly
// exercised the child branch, or that answered a pane call with a version
// string, would make every other file's green meaningless.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { createSubagentExtension, type RunRecord } from "../../index.ts";
import { createRunLifecycleService } from "../../lifecycle.ts";
import { LIST_DETAIL_BUDGET } from "../../listview.ts";
import { createNotificationOwner } from "../../notifications.ts";
import { createNotificationView } from "../../presentation/notification-view.ts";
import { createRunRegistry } from "../../registry.ts";
import { createRunLaunchExecutor } from "../../runtime/run-launch-executor.ts";
import { createRunLaunchService } from "../../runtime/run-launch-service.ts";
import { createWorkerOwner } from "../../worker-owner.ts";
import {
	buildWorkerBriefFromDecision,
	resolveWorkerLaunchDecision,
	workerRepoId,
} from "../../worker-authorization.ts";
import {
	defaultExecutionModeInfo,
	ORCHESTRATION_EVENTS,
	reviewChangeKey,
	type RunStartedPayload,
	type RunSettledPayload,
} from "../../../orchestrator/events.ts";
import { createFakeHost } from "../fake-pi.ts";
import { waitFor, withEnv, withTempAgentDir } from "../helpers.ts";
import { createHarness, SESSION_ID, withHarness } from "../support/lifecycle-harness.ts";
import { FakeRpcChild } from "../support/rpc-harness.ts";

test("the harness exercises the parent branch even inside a pi subagent child", async () => {
	// This guards the harness, not the extension: createHarness clears
	// PI_TMUX_SUBAGENT_CHILD, which the extension factory branches on. Without
	// that, every test would silently register the child reporter instead of the
	// parent tools. Re-run the suite with PI_TMUX_SUBAGENT_CHILD=1 in the ambient
	// environment to check this holds.
	await withEnv(
		{ PI_TMUX_SUBAGENT_CHILD: "1", PI_TMUX_SUBAGENT_RESULT: "/tmp/should-not-be-used.jsonl" },
		async () => {
			await withTempAgentDir(async () => {
				const harness = await createHarness();
				try {
					assert.ok(harness.tools.has("subagent"), "parent tools are registered");
					assert.ok(harness.tools.has("subagent_status"), "parent tools are registered");
				} finally {
					await harness.shutdown();
				}
			});
		},
	);
});

test("subagent launches a child via RPC and returns immediately", async () => {
	await withHarness(undefined, async (h) => {
		const { text, details } = await h.call("subagent", { task: "Do the thing" });
		const run = details as unknown as RunRecord;

		assert.match(text, new RegExp(`Subagent ${run.id} started\\.`));
		assert.ok(text.includes("Model: example/parent/model (medium)"));
		assert.ok(text.includes(`pi --attach-subagent '${run.id}'`));

		assert.equal(h.spawnedRpc.length, 1, "an RPC worker is spawned");
		const spawned = h.spawnedRpc[0]!;
		assert.ok(spawned.options.args.includes("--mode") && spawned.options.args.includes("rpc"));
		assert.ok(spawned.options.args.includes("--provider"));
		assert.equal(spawned.options.env.PI_ORCHESTRATOR_ROLE, "worker");

		const runs = await h.readRuns();
		assert.equal(runs.length, 1);
		assert.equal(runs[0].status, "running");
		assert.equal(runs[0].task, "Do the thing");
	});
});

test("subagent rejects an empty task and a missing cwd", async () => {
	await withHarness(undefined, async (h) => {
		await assert.rejects(() => h.call("subagent", { task: "   " }), /must not be empty/);
		await assert.rejects(() => h.call("subagent", { task: "x", cwd: "/definitely/not/here" }), /does not exist/);
	});
});

test("runs beyond the concurrency cap are queued and start when a slot frees", async () => {
	await withHarness({ maxConcurrent: "1" }, async (h) => {
		const first = (await h.call("subagent", { task: "first" })).details as unknown as RunRecord;
		const second = (await h.call("subagent", { task: "second" })).details as unknown as RunRecord;

		const runs = await h.readRuns();
		assert.equal(runs.find((run) => run.id === first.id)?.status, "running");
		assert.equal(runs.find((run) => run.id === second.id)?.status, "queued");

		await h.call("subagent_cancel", { id: first.id });
		await waitFor(async () => (await h.readRuns()).find((run) => run.id === second.id)?.status === "running");
	});
});

test("subagent_cancel kills the tmux session and is idempotent once terminal", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "cancel me" })).details as unknown as RunRecord;
		const killed = await h.call("subagent_cancel", { id: run.id });
		assert.match(killed.text, new RegExp(`Subagent ${run.id} cancelled`));
		assert.equal(h.rpcChildren.get(run.id)?.killed, true, "the RPC worker is killed");

		// Cancellation is terminal for a parked parent too, so it publishes the same
		// in-process settlement event a finished run does — once.
		const settled = h.events.filter(
			(event) => event.channel === ORCHESTRATION_EVENTS.runSettled && (event.data as RunSettledPayload).runId === run.id,
		);
		assert.equal(settled.length, 1, "one terminal event per run id");
		assert.equal((settled[0]!.data as RunSettledPayload).status, "cancelled");

		const again = await h.call("subagent_cancel", { id: run.id });
		assert.match(again.text, /already cancelled/);
		await assert.rejects(() => h.call("subagent_cancel", { id: "no-such-run" }), /Unknown subagent run/);
		const after = h.events.filter(
			(event) => event.channel === ORCHESTRATION_EVENTS.runSettled && (event.data as RunSettledPayload).runId === run.id,
		);
		assert.equal(after.length, 1, "a repeated cancel does not publish a second terminal event");
	});
});

test("subagent_status lists runs and inspects one", async () => {
	await withHarness(undefined, async (h) => {
		const empty = await h.call("subagent_status", {});
		assert.match(empty.text, /No subagent runs/);

		const run = (await h.call("subagent", { task: "inspect me" })).details as unknown as RunRecord;
		const listed = await h.call("subagent_status", {});
		assert.ok(listed.text.includes(run.id));
		assert.ok(listed.text.includes("inspect me"));

		const inspected = await h.call("subagent_status", { id: run.id });
		assert.ok(inspected.text.includes(`model: example/parent/model (medium)`));
		await assert.rejects(() => h.call("subagent_status", { id: "nope" }), /Unknown subagent run/);
	});
});

test("the list view caps its pane output across the whole list", async () => {
	// Polling this tool is the only way to collect a result, so the list is a
	// per-turn cost. It used to carry PANE_PREVIEW_LINES for EVERY live
	// run; now the pane budget is on the LIST, and the runs outside it get one line.
	await withHarness(undefined, async (h) => {
		const ids: string[] = [];
		for (let index = 0; index < 4; index += 1) {
			const run = (await h.call("subagent", { task: `bounded ${index}` })).details as unknown as RunRecord;
			ids.push(run.id);
		}
		await waitFor(async () => (await h.readRuns()).filter((run) => run.status === "running").length === 4);

		const listed = await h.call("subagent_status", {});
		for (const id of ids) assert.ok(listed.text.includes(id), `every run is listed: ${id}`);
		assert.equal(listed.text.split("task: bounded").length - 1, 2);

		const compact = await h.call("subagent_status", { compact: true });
		assert.ok(!compact.text.includes("task: bounded"), `compact carries no detail block: ${compact.text}`);
		assert.equal(
			compact.text.split("\n").filter((line) => line.trim().length > 0).length,
			4,
			`compact is one line per run, so every run appears exactly once: ${compact.text}`,
		);
		// A run that did not earn a block is still legible: id, status, then usage.
		assert.match(compact.text, new RegExp(`${ids[0]}  running`));
	});
});

test("include_output says which finished outputs the budget left out", async () => {
	// The list's budget caps the detail blocks, and the output lives inside one. A
	// bound that withholds an answer silently is worse than an expensive list: a
	// model that cannot tell "left out" from "there is none" will not go and ask.
	await withHarness(undefined, async (h) => {
		const ids: string[] = [];
		for (let index = 0; index < 3; index += 1) {
			const run = (await h.call("subagent", { task: `answer ${index}` })).details as unknown as RunRecord;
			ids.push(run.id);
			await h.completeRun(run, { output: `ANSWER-${index}` });
		}

		const listed = await h.call("subagent_status", { include_output: true });
		assert.equal(listed.text.split("ANSWER-").length - 1, 1, `one answer fits the budget: ${listed.text}`);
		assert.match(listed.text, /2 finished run\(s\) have output that this list's detail budget left out/);
		assert.match(listed.text, /subagent_status\(\{ id \}\)/, "and it says how to get the rest");

		// Each one is still reachable by id, which is the point of the note.
		for (const [index, id] of ids.entries()) {
			const inspected = await h.call("subagent_status", { id });
			assert.ok(inspected.text.includes(`ANSWER-${index}`), `${id} still has its answer`);
		}
	});
});

test("subagent_clean reaps finished runs but leaves active ones alone", async () => {
	await withHarness(undefined, async (h) => {
		const done = (await h.call("subagent", { task: "finishes" })).details as unknown as RunRecord;
		const active = (await h.call("subagent", { task: "still going" })).details as unknown as RunRecord;
		await h.completeRun(done, { output: "ok" });

		const cleaned = await h.call("subagent_clean", {});
		assert.match(cleaned.text, /Cleaned 1 settled run\(s\), deleted 0 run dir\(s\), skipped 1/);

		const stillThere = (await h.readRuns()).find((run) => run.id === active.id);
		assert.equal(stillThere?.status, "running");
	});
});

test("the single-run status path always returns the output, finished or not", async () => {
	// `subagent_wait` is the blocking path now; `subagent_status({ id })` still has
	// to be the right call for collecting a single finished run, with
	// include_output reserved for the list view where many answers would otherwise
	// arrive at once. `compact` is a list-view control for the same reason.
	await withHarness(undefined, async (h) => {
		const live = (await h.call("subagent", { task: "collect me" })).details as unknown as RunRecord;
		await h.waitForChild(live.id);
		await h.completeRun(live, { output: "THE-ACTUAL-OUTPUT" });

		const withoutOutput = await h.call("subagent_status", { id: live.id, include_output: false });
		assert.ok(withoutOutput.text.includes("THE-ACTUAL-OUTPUT"), `the default call must return the answer: ${withoutOutput.text}`);
		assert.match(withoutOutput.text, /completed/);

		// A list-view flag must never reach the collection path.
		const compactInspect = await h.call("subagent_status", { id: live.id, compact: true });
		assert.ok(compactInspect.text.includes("THE-ACTUAL-OUTPUT"), `compact does not apply to an id: ${compactInspect.text}`);
	});
});

test("drainQueue launches up to maxConcurrent queued runs concurrently without exceeding cap", async () => {
	await withTempAgentDir(async () => {
		let preShutdownRuns: RunRecord[] = [];
		const seed = await createHarness({ maxConcurrent: "1" });
		try {
			await seed.call("subagent", { task: "already running" });
			await seed.call("subagent", { task: "queued 1" });
			await seed.call("subagent", { task: "queued 2" });
			await seed.call("subagent", { task: "queued 3" });
			preShutdownRuns = await seed.readRuns();
		} finally {
			await seed.shutdown();
		}
		// Simulate an ungraceful crash where the running child died (rpcTerminatedOnShutdown)
		// before session_shutdown could cancel the queued runs.
		preShutdownRuns[0]!.rpcTerminatedOnShutdown = true;
		await writeFile(
			path.join(process.env.PI_CODING_AGENT_DIR!, "subagents", SESSION_ID, "runs.json"),
			JSON.stringify(preShutdownRuns, null, 2),
			"utf8",
		);

		const reloaded = await createHarness({ maxConcurrent: "3" });
		try {
			await reloaded.call("subagent", { task: "reentrant extra" });
			const status = await reloaded.call("subagent_status", {});
			const runs = (status.details as { runs: RunRecord[] }).runs;
			assert.equal(runs.filter((r) => r.status === "running").length, 3, "exactly maxConcurrent (3) runs may be active");
			assert.equal(runs.filter((r) => r.status === "queued").length, 1, "remaining 1 run stays queued after shutdown-killed run transitions to failed");
		} finally {
			await reloaded.shutdown();
		}
	});
});

test("subagent defaults non-interactive Git and SSH env vars when unset or empty", async () => {
	await withEnv(
		{
			GIT_TERMINAL_PROMPT: undefined,
			GCM_INTERACTIVE: undefined,
			GIT_SSH_COMMAND: undefined,
		},
		async () => {
			await withHarness(undefined, async (h) => {
				await h.call("subagent", { task: "unset git/ssh env" });
				const env = h.spawnedRpc[0]!.options.env;
				assert.equal(env.GIT_TERMINAL_PROMPT, "0");
				assert.equal(env.GCM_INTERACTIVE, "never");
				assert.equal(env.GIT_SSH_COMMAND, "ssh -o BatchMode=yes");
			});
		},
	);

	await withEnv(
		{
			GIT_TERMINAL_PROMPT: "",
			GCM_INTERACTIVE: "",
			GIT_SSH_COMMAND: "",
		},
		async () => {
			await withHarness(undefined, async (h) => {
				await h.call("subagent", { task: "empty git/ssh env" });
				const env = h.spawnedRpc[0]!.options.env;
				assert.equal(env.GIT_TERMINAL_PROMPT, "0");
				assert.equal(env.GCM_INTERACTIVE, "never");
				assert.equal(env.GIT_SSH_COMMAND, "ssh -o BatchMode=yes");
			});
		},
	);
});

test("subagent preserves non-empty Git and SSH env overrides verbatim", async () => {
	await withEnv(
		{
			GIT_TERMINAL_PROMPT: "1",
			GCM_INTERACTIVE: "always",
			GIT_SSH_COMMAND: "ssh -i ~/.ssh/custom_key -o IdentitiesOnly=yes",
		},
		async () => {
			await withHarness(undefined, async (h) => {
				await h.call("subagent", { task: "custom git/ssh env" });
				const env = h.spawnedRpc[0]!.options.env;
				assert.equal(env.GIT_TERMINAL_PROMPT, "1");
				assert.equal(env.GCM_INTERACTIVE, "always");
				assert.equal(env.GIT_SSH_COMMAND, "ssh -i ~/.ssh/custom_key -o IdentitiesOnly=yes");
			});
		},
	);
});

test("default maxConcurrent is 8 when PI_SUBAGENT_MAX_CONCURRENT is unset", async () => {
	await withEnv({ PI_SUBAGENT_MAX_CONCURRENT: undefined }, async () => {
		await withHarness(undefined, async (h) => {
			let ninthText = "";
			for (let i = 0; i < 9; i += 1) {
				const res = await h.call("subagent", { task: `task ${i + 1}` });
				if (i === 8) ninthText = res.text;
			}
			const runs = await h.readRuns();
			assert.equal(runs.filter((r) => r.status === "running").length, 8, "8 runs should be running under default cap");
			assert.equal(runs.filter((r) => r.status === "queued").length, 1, "9th run should be queued");
			assert.ok(ninthText.includes("8/8 active"), `expected 8/8 active in queued message, got: ${ninthText}`);
		});
	});
});

test("session_shutdown while runs are launching/queued does not spawn orphan workers", async () => {
	await withHarness({ maxConcurrent: "1" }, async (h) => {
		const p1 = h.call("subagent", { task: "launching first" });
		const p2 = h.call("subagent", { task: "queued second" });
		await h.shutdown();
		await Promise.allSettled([p1, p2]);

		assert.equal(h.spawnedRpc.length, 0, "no RPC workers should be spawned after session_shutdown");
		const runs = await h.readRuns();
		assert.equal(runs.length, 2, "both runs must be accounted for in runs.json");
		for (const run of runs) {
			assert.equal(run.status, "cancelled", `run ${run.id} should be cancelled without a worker`);
		}
	});
});

test("queued runs are cancelled on session_shutdown and do not auto-launch on reload", async () => {
	await withTempAgentDir(async () => {
		const first = await createHarness({ maxConcurrent: "1" });
		let firstRunId = "";
		let queuedId1 = "";
		let queuedId2 = "";
		try {
			const r1 = (await first.call("subagent", { task: "active run" })).details as unknown as RunRecord;
			const r2 = (await first.call("subagent", { task: "queued 1" })).details as unknown as RunRecord;
			const r3 = (await first.call("subagent", { task: "queued 2" })).details as unknown as RunRecord;
			firstRunId = r1.id;
			queuedId1 = r2.id;
			queuedId2 = r3.id;

			const beforeShutdown = await first.readRuns();
			assert.equal(beforeShutdown.find((r) => r.id === firstRunId)?.status, "running");
			assert.equal(beforeShutdown.find((r) => r.id === queuedId1)?.status, "queued");
			assert.equal(beforeShutdown.find((r) => r.id === queuedId2)?.status, "queued");
		} finally {
			await first.shutdown();
		}

		const afterShutdown = await first.readRuns();
		assert.equal(afterShutdown.length, 3);
		assert.equal(afterShutdown.find((r) => r.id === queuedId1)?.status, "cancelled");
		assert.equal(afterShutdown.find((r) => r.id === queuedId2)?.status, "cancelled");

		const reloaded = await createHarness({ maxConcurrent: "3" });
		try {
			assert.equal(reloaded.spawnedRpc.length, 0, "reloading must not auto-launch cancelled queued runs");
			const runs = await reloaded.readRuns();
			assert.equal(runs.length, 3);
			assert.equal(runs.find((r) => r.id === queuedId1)?.status, "cancelled");
			assert.equal(runs.find((r) => r.id === queuedId2)?.status, "cancelled");
		} finally {
			await reloaded.shutdown();
		}
	});
});

test("session_shutdown during drainQueue admission cancels admitted runs without leaving phantom running records", async () => {
	await withHarness({ maxConcurrent: "1" }, async (h) => {
		const first = (await h.call("subagent", { task: "first running" })).details as unknown as RunRecord;
		const second = (await h.call("subagent", { task: "second queued" })).details as unknown as RunRecord;
		await h.waitForChild(first.id);

		// Cancelling first synchronously triggers void drainQueue(), which flips
		// second to "running", adds it to launching, and suspends at await persist().
		await h.call("subagent_cancel", { id: first.id });
		// Immediately shut down while drainQueue is mid-admission before launchRun spawns.
		await h.shutdown();

		assert.equal(h.spawnedRpc.length, 1, "second run must not spawn an RPC worker after session_shutdown");
		// Read synchronously right after shutdown() resolves to verify shutdown awaited
		// in-flight drainQueue and persisted the cancelled state before returning.
		const runsPath = path.join(process.env.PI_CODING_AGENT_DIR!, "subagents", SESSION_ID, "runs.json");
		const runs = JSON.parse(readFileSync(runsPath, "utf8")) as RunRecord[];
		assert.equal(runs.length, 2, "both runs must be present in runs.json");
		assert.equal(runs.find((r) => r.id === first.id)?.status, "cancelled");
		assert.equal(
			runs.find((r) => r.id === second.id)?.status,
			"cancelled",
			"admitted run must be cancelled rather than left as a phantom running record",
		);
	});
});

function raceDecision(run: RunRecord, tools: readonly string[]) {
	const repoId = workerRepoId(run.cwd);
	return resolveWorkerLaunchDecision({
		parentSessionId: SESSION_ID,
		workerId: run.id,
		runId: run.id,
		taskId: run.id,
		repoId,
		briefRepoId: repoId,
		role: "coder",
		mode: "implement",
		modeSource: "none",
		requestedTools: tools,
		capabilityCeiling: [],
		policyVersion: 1,
		briefInputs: {
			task: run.task,
			artifactScope: ["."],
			eligibleSkills: [],
			inputs: {},
			completionCriteria: ["Complete the bounded task."],
			verificationCriteria: ["Run focused verification."],
			handoff: { mode: "standalone" },
		},
	});
}

async function exerciseStaleBriefLaunchRace(mode: "cancel" | "shutdown"): Promise<void> {
	await withTempAgentDir(async (agentDir) => {
		const runDir = path.join(agentDir, "run-race");
		await mkdir(runDir, { recursive: true });
		const run: RunRecord = {
			id: "run-stale-brief-race",
			task: "stale brief launch race",
			cwd: process.cwd(),
			provider: "example",
			model: "parent/model",
			thinking: "medium",
			tmuxSession: "pi-agent-run-stale-brief-race",
			tmuxTarget: "pi-agent-run-stale-brief-race:0.0",
			attachCommand: "",
			runDir,
			resultPath: path.join(runDir, "result.json"),
			trusted: true,
			status: "running",
			createdAt: 1,
			mode: "standalone",
			attempt: 1,
			role: "coder",
			tools: ["read"],
			capabilities: [],
			eligibleSkills: [],
			executionMode: "implement",
			executionModeSource: "none",
		};
		const decision = raceDecision(run, ["read"]);
		run.workerBrief = buildWorkerBriefFromDecision(raceDecision(run, ["read", "write"]));

		let enteredResolve!: () => void;
		const entered = new Promise<void>((resolve) => {
			enteredResolve = resolve;
		});
		let releaseResolve!: () => void;
		const release = new Promise<void>((resolve) => {
			releaseResolve = resolve;
		});
		let spawnCalls = 0;
		let shuttingDown = false;
		let cancelledBeforeLaunch = 0;
		const lifecycle = createRunLifecycleService();
		const registry = createRunRegistry();
		registry.register(run);
		const workerOwner = createWorkerOwner(registry);
		const executor = createRunLaunchExecutor({
			pi: {} as never,
			spawnRpc: () => {
				spawnCalls += 1;
				return new FakeRpcChild({
					sessionFile: path.join(runDir, "session.jsonl"),
					sessionId: run.id,
				});
			},
			uiHooks: {},
			getSessionContext: () => ({ sessionManager: { getSessionId: () => SESSION_ID } }) as never,
			isShuttingDown: () => shuttingDown,
			getActiveTools: () => ["read", "write"],
			preparation: {
				ensureRunDirectories: async () => undefined,
				buildBrief: () => run.workerBrief!,
				consumeLaunchDecision: () => decision,
				writeBrief: async () => {
					enteredResolve();
					await release;
				},
				prepareHandoffAndBrief: async () => undefined,
			},
			workerOwner,
			lifecycle,
			notifications: {
				notifyOperationalWarning: () => undefined,
				publishRunSettled: () => undefined,
			} as never,
			persist: async () => undefined,
			cancelBeforeLaunch: async (candidate) => {
				cancelledBeforeLaunch += 1;
				lifecycle.cancel(candidate);
			},
			markRunFailed: async () => undefined,
			getHandlers: () => ({}) as never,
		});

		const launching = executor.launchRun(run);
		await entered;
		if (mode === "cancel") lifecycle.cancel(run);
		else shuttingDown = true;
		releaseResolve();
		await launching;

		assert.equal(spawnCalls, 0, `${mode} during stale-brief rewrite must not spawn a worker`);
		if (mode === "shutdown") {
			assert.equal(cancelledBeforeLaunch, 1, "shutdown cancels the admitted run before spawn");
			assert.equal(run.status, "cancelled");
		}
	});
}

test("SUB17-SEC-05 cancellation during stale-brief rewrite spawns no worker", async () => {
	await exerciseStaleBriefLaunchRace("cancel");
});

test("SUB17-SEC-05 shutdown during stale-brief rewrite spawns no worker", async () => {
	await exerciseStaleBriefLaunchRace("shutdown");
});

test("SUB17-SEC-06 review launch pins the branch before async preparation and sends it on run-started", async () => {
	await withTempAgentDir(async () => {
		const repo = await mkdtemp(path.join(tmpdir(), "subagent-review-launch-"));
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

			const registry = createRunRegistry();
			const emitted: Array<{ channel: string; data: unknown }> = [];
			const notifications = createNotificationOwner({
				pi: {
					events: {
						emit: (channel: string, data: unknown) => {
							emitted.push({ channel, data });
						},
					},
				} as never,
				notifyOnCompletion: true,
				getRuns: () => registry,
				persist: async () => undefined,
				refreshStatusWidget: () => undefined,
				isShuttingDown: () => false,
				isWaitComplete: () => false,
				getSessionContext: () => undefined,
				sanitizeText: (value) => value,
				notificationView: createNotificationView({ reportSummaryDigestChars: 40 }),
				sendMessage: () => undefined,
				appendEntry: () => undefined,
			});
			let keyDuringStart = "";
			const service = createRunLaunchService({
				ensureSessionPaths: async () => {
					// The branch switches after dispatch captured its key but before the
					// run is admitted or announced.
					git("checkout", "-b", "branch-b");
					keyDuringStart = reviewChangeKey(repo);
				},
				getSessionRunsDir: () => path.join(repo, ".runs"),
				getActiveTools: () => ["read"],
				getThinkingLevel: () => "medium",
				preparation: {
					ensureRunDirectories: async () => undefined,
					prepareHandoffAndBrief: async () => undefined,
				} as never,
				registry,
				notifications,
				isShuttingDown: () => false,
				cancelBeforeLaunch: async () => undefined,
				persist: async () => undefined,
				drainQueue: async () => undefined,
				refreshStatusWidget: () => undefined,
				addCurrentSessionRun: () => undefined,
				refreshParentExecutionMode: async () => defaultExecutionModeInfo(),
			});

			const run = await service.launchSingleRun(
				{ cwd: repo, model: { provider: "example", id: "model" }, isProjectTrusted: () => false } as never,
				{ task: "Review the branch", cwd: repo, role: "reviewer", source: "review-command" },
			);
			const keyB = reviewChangeKey(repo);
			assert.notEqual(keyDuringStart, keyA);
			assert.equal(keyDuringStart, keyB);
			assert.equal(run.reviewChangeKey, keyA, "the run record keeps the dispatch-time branch key");
			const runStarted = emitted.filter((event) => event.channel === ORCHESTRATION_EVENTS.runStarted);
			assert.equal(runStarted.length, 1);
			assert.equal(
				(runStarted[0]?.data as RunStartedPayload).reviewChangeKey,
				keyA,
				"run-started must announce the captured key rather than the later branch",
			);
			assert.notEqual((runStarted[0]?.data as RunStartedPayload).reviewChangeKey, keyB);
		} finally {
			await rm(repo, { recursive: true, force: true });
		}
	});
});
