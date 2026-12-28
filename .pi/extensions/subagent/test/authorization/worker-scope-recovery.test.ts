// SEC-01 recovery scope regressions: recorded run tools/capabilities are
// authoritative over a stale or widened workerBrief on queued reload,
// standalone retry, resume and takeover. Normal launches remain unchanged.

import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import type { RunRecord, SubagentTestHooks } from "../../index.ts";
import {
	WORKER_LAUNCH_ENV,
	buildWorkerBriefFromDecision,
	parseWorkerLaunchRecordEnv,
	resolveWorkerLaunchDecision,
	workerRepoId,
	type WorkerBrief,
} from "../../worker-authorization.ts";
import { waitFor, withTempAgentDir } from "../helpers.ts";
import { SESSION_ID, createHarness, withHarness, type Harness } from "../support/lifecycle-harness.ts";

function briefFor(
	run: RunRecord,
	requestedTools: readonly string[],
	capabilityCeiling: readonly string[],
): WorkerBrief {
	const decision = resolveWorkerLaunchDecision({
		parentSessionId: SESSION_ID,
		workerId: run.id,
		runId: run.id,
		taskId: run.recovery?.taskId ?? run.stepId ?? run.id,
		repoId: workerRepoId(run.cwd),
		briefRepoId: workerRepoId(run.cwd),
		role: run.role,
		mode: run.executionMode ?? "implement",
		modeSource: run.executionModeSource ?? "none",
		requestedTools,
		capabilityCeiling,
		policyVersion: 1,
		briefInputs: {
			task: run.task,
			artifactScope: ["."],
			eligibleSkills: run.eligibleSkills ?? [],
			inputs: {},
			completionCriteria: ["Complete the bounded task."],
			verificationCriteria: ["Run focused verification."],
			handoff: { mode: "standalone" },
		},
	});
	return buildWorkerBriefFromDecision(decision);
}

function launchFor(h: Harness, runId: string) {
	const entry = h.spawnedRpc.find((candidate) => candidate.runId === runId);
	assert.ok(entry, `no spawned child for ${runId}`);
	const launch = parseWorkerLaunchRecordEnv(entry.options.env[WORKER_LAUNCH_ENV]);
	assert.ok(launch, `no trusted launch record for ${runId}`);
	const args = entry.options.args;
	const toolsIndex = args.indexOf("--tools");
	return {
		entry,
		launch,
		toolsArg: toolsIndex >= 0 ? args[toolsIndex + 1] : undefined,
		noTools: args.includes("--no-tools"),
	};
}

function seededRun(agentDir: string, cwd: string, id: string, overrides: Partial<RunRecord> = {}): RunRecord {
	const runDir = path.join(agentDir, "subagents", SESSION_ID, id);
	return {
		id,
		task: `seeded ${id}`,
		cwd,
		provider: "example",
		model: "parent/model",
		thinking: "medium",
		tmuxSession: `pi-agent-${id}`,
		tmuxTarget: `pi-agent-${id}:0.0`,
		attachCommand: "",
		runDir,
		resultPath: path.join(runDir, "result.json"),
		trusted: true,
		status: "queued",
		deliveryState: "unconsumed",
		createdAt: Date.now() - 1_000,
		mode: "standalone",
		attempt: 1,
		role: "coder",
		tools: ["read"],
		capabilities: [],
		eligibleSkills: [],
		executionMode: "implement",
		executionModeSource: "none",
		...overrides,
	};
}

async function seedQueuedRun(
	agentDir: string,
	run: RunRecord,
	brief: WorkerBrief,
): Promise<void> {
	const sessionDir = path.join(agentDir, "subagents", SESSION_ID);
	await mkdir(path.join(run.runDir, "session"), { recursive: true, mode: 0o700 });
	await writeFile(path.join(sessionDir, "runs.json"), JSON.stringify([run]), "utf8");
	await writeFile(path.join(sessionDir, "plans.json"), JSON.stringify([]), "utf8");
	await writeFile(path.join(run.runDir, "brief.json"), JSON.stringify(brief), "utf8");
}

test("SEC-01 queued reload intersects a stale brief with recorded tools and explicit empty capabilities", async () => {
	await withTempAgentDir(async (agentDir) => {
		const cwd = process.cwd();
		const run = seededRun(agentDir, cwd, "run-queued-stale");
		const staleBrief = briefFor(run, ["read", "write", "bash"], ["git:push"]);
		run.workerBrief = staleBrief;
		await seedQueuedRun(agentDir, run, staleBrief);

		const h = await createHarness({
			maxConcurrent: "4",
			activeTools: ["read", "write", "edit", "bash"],
		});
		try {
			await h.waitForChild(run.id);
			const { launch, toolsArg, noTools } = launchFor(h, run.id);
			assert.deepEqual(launch.tools, ["read"], "stale brief tools cannot widen recorded run.tools");
			assert.deepEqual(launch.capabilityCeiling, [], "stale brief capabilities cannot widen explicit empty ceiling");
			assert.deepEqual(launch.integrations, ["local"]);
			assert.equal(toolsArg, "read");
			assert.equal(noTools, false);

			const persisted = (await h.readRuns()).find((candidate) => candidate.id === run.id);
			assert.ok(persisted?.workerBrief);
			assert.deepEqual(persisted.workerBrief.grantedTools, ["read"]);
			assert.deepEqual(persisted.workerBrief.capabilityCeiling, []);
		} finally {
			await h.shutdown();
		}
	});
});

test("SEC-01 queued reload preserves explicit empty tools as --no-tools despite stale brief", async () => {
	await withTempAgentDir(async (agentDir) => {
		const cwd = process.cwd();
		const run = seededRun(agentDir, cwd, "run-queued-empty", { tools: [] });
		const staleBrief = briefFor(run, ["read", "write"], []);
		run.workerBrief = staleBrief;
		await seedQueuedRun(agentDir, run, staleBrief);

		const h = await createHarness({
			maxConcurrent: "4",
			activeTools: ["read", "write", "edit", "bash"],
		});
		try {
			await h.waitForChild(run.id);
			const { launch, noTools } = launchFor(h, run.id);
			assert.deepEqual(launch.tools, []);
			assert.equal(noTools, true, "explicit empty recorded tools stay empty");
		} finally {
			await h.shutdown();
		}
	});
});

test("SEC-01 queued reload resolves legacy modifier tools before intersecting a stale brief", async () => {
	await withTempAgentDir(async (agentDir) => {
		const project = path.join(agentDir, "project");
		await mkdir(path.join(project, ".pi"), { recursive: true });
		await writeFile(
			path.join(project, ".pi", "settings.json"),
			JSON.stringify({ defaultTools: ["read", "edit"] }),
			"utf8",
		);
		const run = seededRun(agentDir, project, "run-queued-legacy", {
			tools: ["-edit", "+grep"],
		});
		const staleBrief = briefFor(run, ["read", "edit", "write", "grep"], []);
		run.workerBrief = staleBrief;
		await seedQueuedRun(agentDir, run, staleBrief);

		const h = await createHarness({
			maxConcurrent: "4",
			cwd: project,
			activeTools: ["read", "write", "edit", "bash"],
		});
		try {
			await h.waitForChild(run.id);
			const { launch, toolsArg } = launchFor(h, run.id);
			assert.deepEqual(launch.tools, ["grep", "read"], "legacy modifiers resolve to child defaults and intersect");
			assert.equal(toolsArg, "read,grep");
		} finally {
			await h.shutdown();
		}
	});
});

test("SEC-01 standalone retry and takeover preserve recorded scope over stale briefs", async () => {
	const parentCalls: { tools: string[]; capabilities: string[] }[] = [];
	let hooks: SubagentTestHooks | undefined;
	await withHarness(
		{
			maxConcurrent: "4",
			extensionDeps: {
				workerRecoveryRetryLimit: 1,
				parentTakeover: (request: { tools: string[]; capabilities: string[] }) => {
					parentCalls.push({ tools: request.tools, capabilities: request.capabilities });
					return { executed: true };
				},
				onTestHooks: (value: SubagentTestHooks) => {
					hooks = value;
				},
			} as never,
		},
		async (h) => {
			h.setSelectAnswer("Allow parent takeover");
			const started = await h.call("subagent", {
				task: "retry stale brief fixture",
				role: "coder",
				tools: ["read", "write"],
				capabilities: ["git:push"],
				maxTurns: 2,
			});
			const first = started.details as RunRecord;
			const firstChild = await h.waitForChild(first.id);
			assert.ok(hooks);
			const liveFirst = hooks.runs.get(first.id);
			assert.ok(liveFirst);
			// The persisted brief remains the wide initial one; the recorded run scope is narrowed.
			assert.ok(liveFirst.workerBrief?.grantedTools.includes("write"));
			liveFirst.tools = ["read"];
			liveFirst.capabilities = [];
			firstChild.emit("error", new Error("spawn EAGAIN: worker unavailable"));

			let second: RunRecord | undefined;
			await waitFor(async () => {
				second = (await h.readRuns()).find((run) => run.id !== first.id && run.task === first.task);
				return Boolean(second);
			});
			assert.ok(second);
			assert.deepEqual(second.tools, ["read"], "retry records intersected tools");
			assert.deepEqual(second.capabilities, [], "retry records explicit empty capabilities");
			const secondChild = await h.waitForChild(second.id);
			const secondLaunch = launchFor(h, second.id);
			assert.deepEqual(secondLaunch.launch.tools, ["read"]);
			assert.deepEqual(secondLaunch.launch.capabilityCeiling, []);
			assert.equal(secondLaunch.toolsArg, "read");

			const liveSecond = hooks.runs.get(second.id);
			assert.ok(liveSecond);
			liveSecond.workerBrief = briefFor(second, ["read", "write"], ["git:push"]);
			secondChild.emit("error", new Error("spawn EAGAIN: worker unavailable"));
			await waitFor(() => parentCalls.length === 1);
			assert.deepEqual(parentCalls[0]!.tools, ["read"], "takeover uses recorded tools over stale brief");
			assert.deepEqual(parentCalls[0]!.capabilities, [], "takeover uses recorded capabilities over stale brief");
		},
	);
});

test("SEC-01 resume preserves recorded scope over a stale widened brief", async () => {
	let hooks: SubagentTestHooks | undefined;
	await withHarness(
		{
			maxConcurrent: "4",
			extensionDeps: {
				onTestHooks: (value: SubagentTestHooks) => {
					hooks = value;
				},
			} as never,
		},
		async (h) => {
			const started = await h.call("subagent", {
				task: "resume stale brief fixture",
				role: "coder",
				tools: ["read", "write"],
				capabilities: ["git:push"],
			});
			const initial = started.details as RunRecord;
			await h.waitForChild(initial.id);
			const sessionFile = path.join(initial.runDir, "session", "standalone.jsonl");
			await writeFile(
				sessionFile,
				`${JSON.stringify({ type: "session", version: 3, id: initial.id, timestamp: new Date().toISOString(), cwd: initial.cwd })}\n`,
				"utf8",
			);
			assert.ok(hooks);
			const live = hooks.runs.get(initial.id);
			assert.ok(live);
			live.sessionFile = sessionFile;
			await h.completeRun(initial);

			live.tools = ["read"];
			live.capabilities = [];
			live.workerBrief = briefFor(live, ["read", "write"], ["git:push"]);

			const resumed = (await h.call("subagent_resume", {
				id: initial.id,
				message: "continue within recorded scope",
			})).details as RunRecord;
			await h.waitForChild(resumed.id);
			assert.deepEqual(resumed.tools, ["read"], "resumed run records intersected tools");
			assert.deepEqual(resumed.capabilities, [], "resumed run records explicit empty capabilities");
			assert.deepEqual(resumed.workerBrief?.grantedTools, ["read"]);
			assert.deepEqual(resumed.workerBrief?.capabilityCeiling, []);
			const launch = launchFor(h, resumed.id);
			assert.deepEqual(launch.launch.tools, ["read"]);
			assert.deepEqual(launch.launch.capabilityCeiling, []);
			assert.equal(launch.toolsArg, "read");
		},
	);
});

test("SEC-01 normal launch and recovery keep matching recorded scopes unchanged", async () => {
	const parentCalls: { tools: string[]; capabilities: string[] }[] = [];
	await withHarness(
		{
			maxConcurrent: "4",
			extensionDeps: {
				workerRecoveryRetryLimit: 0,
				parentTakeover: (request: { tools: string[]; capabilities: string[] }) => {
					parentCalls.push({ tools: request.tools, capabilities: request.capabilities });
					return { executed: true };
				},
			} as never,
		},
		async (h) => {
			h.setSelectAnswer("Allow parent takeover");
			const started = await h.call("subagent", {
				task: "normal scope fixture",
				role: "coder",
				tools: ["read", "bash"],
				capabilities: ["git:push"],
			});
			const run = started.details as RunRecord;
			const child = await h.waitForChild(run.id);
			const launch = launchFor(h, run.id);
			assert.deepEqual(launch.launch.tools, ["bash", "read"]);
			assert.deepEqual(launch.launch.capabilityCeiling, ["git:push"]);
			assert.equal(launch.toolsArg, "read,bash");
			child.emit("error", new Error("spawn EAGAIN: worker unavailable"));
			await waitFor(() => parentCalls.length === 1);
			assert.deepEqual(parentCalls[0]!.tools, ["read", "bash"]);
			assert.deepEqual(parentCalls[0]!.capabilities, ["git:push"]);
		},
	);
});
