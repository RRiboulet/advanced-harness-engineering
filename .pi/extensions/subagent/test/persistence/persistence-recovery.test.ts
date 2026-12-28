// Persistence restart recovery (SUB-08, R6).
//
// Risk covered: `runs.json` and `plans.json` are replaced by two ordered atomic
// renames, so a crash between them leaves the run index newer than the plan
// index. A fresh instance must resume dependencies without relaunching completed
// work or doubling usage, a second reload must be stable, and cleanup after a
// crash must retain an ancestor transcript still held by a resumed live run.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import type { RunRecord } from "../../domain/run.ts";
import type { PlanRecord, PlanStepState } from "../../plan.ts";
import { createPersistenceCoordinator, writeJsonAtomic } from "../../persistence/coordinator.ts";
import type { RunUsage } from "../../usage.ts";
import { waitFor, withTempAgentDir } from "../helpers.ts";
import { SESSION_ID, createHarness } from "../support/lifecycle-harness.ts";

function sessionDir(agentDir: string): string {
	return path.join(agentDir, "subagents", SESSION_ID);
}

function planFixture(id: string, steps: Array<{
	id: string;
	status?: PlanStepState["status"];
	runIds?: string[];
	dependsOn?: string[];
	attempts?: number;
}>): PlanRecord {
	const now = Date.now() - 60_000;
	return {
		id,
		policy: "continue",
		status: "running",
		createdAt: now,
		steps: steps.map((step) => ({
			id: step.id,
			task: `task ${step.id}`,
			cwd: process.cwd(),
			provider: "example",
			model: "parent/model",
			thinking: "medium",
			handoff: "standalone",
			trusted: false,
			dependsOn: step.dependsOn ?? [],
			retries: 0,
			attempts: step.attempts ?? step.runIds?.length ?? 0,
			status: step.status ?? "pending",
			runIds: step.runIds ?? [],
		})),
	};
}

function runFixture(agentDir: string, overrides: Partial<RunRecord> & { id: string }): RunRecord {
	const runDir = path.join(sessionDir(agentDir), overrides.id);
	return {
		task: "task",
		cwd: process.cwd(),
		provider: "example",
		model: "parent/model",
		thinking: "medium",
		tmuxSession: `pi-agent-${overrides.id}`,
		tmuxTarget: `pi-agent-${overrides.id}:0.0`,
		attachCommand: "",
		captureCommand: "",
		runDir,
		resultPath: path.join(runDir, "result.json"),
		trusted: false,
		status: "running",
		createdAt: Date.now() - 30_000,
		mode: "standalone",
		attempt: 1,
		...overrides,
	};
}

async function seedSession(agentDir: string, runs: RunRecord[], plans: PlanRecord[]): Promise<void> {
	const dir = sessionDir(agentDir);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await writeFile(path.join(dir, "runs.json"), JSON.stringify(runs), "utf8");
	await writeFile(path.join(dir, "plans.json"), JSON.stringify(plans), "utf8");
}

async function readRunsFrom(agentDir: string): Promise<RunRecord[]> {
	return JSON.parse(await readFile(path.join(sessionDir(agentDir), "runs.json"), "utf8")) as RunRecord[];
}

async function readPlansFrom(agentDir: string): Promise<PlanRecord[]> {
	return JSON.parse(await readFile(path.join(sessionDir(agentDir), "plans.json"), "utf8")) as PlanRecord[];
}

function stepOf(plan: PlanRecord, id: string): PlanStepState {
	const found = plan.steps.find((step) => step.id === id);
	assert.ok(found, `plan ${plan.id} has no step ${id}`);
	return found;
}

async function waitForPlan(
	agentDir: string,
	predicate: (plan: PlanRecord) => boolean,
	note: string,
): Promise<PlanRecord> {
	let last: PlanRecord | undefined;
	await waitFor(async () => {
		last = (await readPlansFrom(agentDir).catch(() => [] as PlanRecord[]))[0];
		return Boolean(last && predicate(last));
	});
	assert.ok(last, note);
	return last;
}

/** Write a child transcript whose assistant turns report a complete usage object. */
async function writeUsageSession(run: RunRecord, entries: Array<{ input: number; output: number; cost: number }>): Promise<void> {
	const file = path.join(run.runDir, "session", `2026-01-01T00-00-00-000Z_${run.id}.jsonl`);
	const lines = [
		JSON.stringify({ type: "session", version: 3, id: run.id, timestamp: "2026-01-01T00:00:00.000Z", cwd: run.cwd }),
		...entries.map((entry) =>
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					usage: {
						input: entry.input,
						output: entry.output,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: entry.input + entry.output,
						cost: { total: entry.cost },
					},
				},
			}),
		),
	];
	await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	await writeFile(file, `${lines.join("\n")}\n`, "utf8");
}

test("restart from a newer runs index adopts completed work, follows dependencies, keeps usage and is stable on a second reload", async () => {
	await withTempAgentDir(async (agentDir) => {
		const usageA: RunUsage = {
			input: 100,
			output: 20,
			cacheRead: 10,
			cacheWrite: 0,
			totalTokens: 130,
			cost: 0.05,
			turns: 2,
		};
		const plan = planFixture("plan-crash-window", [
			{ id: "a", status: "running", runIds: ["run-a"], attempts: 1 },
			{ id: "b", dependsOn: ["a"] },
			{ id: "c", dependsOn: ["b"] },
		]);
		// The crash window: plans.json still says `a` is running while runs.json
		// already has it completed. This is what a stop between the two renames
		// leaves behind.
		await seedSession(
			agentDir,
			[runFixture(agentDir, {
				id: "run-a",
				status: "completed",
				planId: plan.id,
				stepId: "a",
				usage: usageA,
				finishedAt: Date.now() - 5_000,
			})],
			[plan],
		);

		let runBId = "";
		let runCId = "";
		let finishedUsage: string | undefined;
		const h1 = await createHarness({ maxConcurrent: "4" });
		try {
			const resumed = await waitForPlan(
				agentDir,
				(candidate) => stepOf(candidate, "b").status === "running",
				"the dependent step b never resumed",
			);
			assert.equal(stepOf(resumed, "a").status, "completed");
			assert.deepEqual(stepOf(resumed, "a").runIds, ["run-a"], "the adopted completed attempt keeps its run id");
			assert.equal(stepOf(resumed, "c").status, "pending", "c waits for b");

			const afterResume = await readRunsFrom(agentDir);
			assert.equal(afterResume.filter((run) => run.stepId === "a").length, 1, "completed step a is not relaunched");
			const runB = afterResume.find((run) => run.stepId === "b");
			assert.ok(runB);
			runBId = runB.id;
			assert.equal(afterResume.filter((run) => run.stepId === "b").length, 1);

			await writeUsageSession(runB, [{ input: 50, output: 10, cost: 0.02 }]);
			await h1.completeRun(runB, { output: "b done" });

			const withC = await waitForPlan(
				agentDir,
				(candidate) => stepOf(candidate, "c").status === "running",
				"step c never launched after b completed",
			);
			assert.equal(stepOf(withC, "b").status, "completed");
			const runC = (await readRunsFrom(agentDir)).find((run) => run.stepId === "c");
			assert.ok(runC);
			runCId = runC.id;
			assert.equal((await readRunsFrom(agentDir)).filter((run) => run.stepId === "c").length, 1);

			await writeUsageSession(runC, [{ input: 30, output: 5, cost: 0.01 }]);
			await h1.completeRun(runC, { output: "c done" });

			const finished = await waitForPlan(agentDir, (candidate) => candidate.status === "completed", "the plan never completed");
			assert.deepEqual(finished.steps.map((step) => step.status), ["completed", "completed", "completed"]);
			assert.equal(finished.usage?.input, 180, "plan usage sums each attempt once");
			assert.equal(finished.usage?.output, 35);
			assert.equal(finished.usage?.totalTokens, 225);
			assert.ok(Math.abs((finished.usage?.cost ?? 0) - 0.08) < 1e-9);
			finishedUsage = JSON.stringify(finished.usage ?? null);
		} finally {
			await h1.shutdown();
		}

		// A second fresh instance over the completed persisted state: no launch,
		// no duplicate runs and unchanged usage (not re-added on reload).
		const persistedRunCount = (await readRunsFrom(agentDir)).length;
		assert.equal(persistedRunCount, 3);
		const h2 = await createHarness({ maxConcurrent: "4" });
		try {
			const status = await h2.call("subagent_status", { id: "plan-crash-window" });
			assert.match(status.text, /completed/);
			await waitFor(async () => (await readPlansFrom(agentDir))[0]?.status === "completed");
			const reloaded = (await readPlansFrom(agentDir))[0]!;
			assert.equal(reloaded.status, "completed");
			assert.deepEqual(reloaded.steps.map((step) => step.status), ["completed", "completed", "completed"]);
			assert.deepEqual(reloaded.steps.map((step) => step.runIds), [["run-a"], [runBId], [runCId]]);
			assert.equal(JSON.stringify(reloaded.usage ?? null), finishedUsage, "second reload keeps usage without doubling it");
			assert.equal(reloaded.usage?.input, 180);
			assert.equal(h2.spawnedRpc.length, 0, "a completed plan launches nothing on reload");
			assert.equal((await readRunsFrom(agentDir)).length, persistedRunCount, "no duplicate runs on second reload");
		} finally {
			await h2.shutdown();
		}
	});
});

test("cleanup after a crash restart retains the ancestor transcript still held by a resumed live run", async () => {
	await withTempAgentDir(async (agentDir) => {
		const ancestorDir = path.join(sessionDir(agentDir), "ancestor");
		const resumedDir = path.join(sessionDir(agentDir), "resumed");
		const transcript = path.join(ancestorDir, "session", "fork.jsonl");
		await mkdir(path.dirname(transcript), { recursive: true, mode: 0o700 });
		await mkdir(resumedDir, { recursive: true, mode: 0o700 });
		await writeFile(transcript, `${JSON.stringify({ type: "session", version: 3, id: "ancestor" })}\n`, "utf8");

		const ancestor = runFixture(agentDir, {
			id: "ancestor",
			status: "completed",
			mode: "fork",
			runDir: ancestorDir,
			resultPath: path.join(ancestorDir, "result.json"),
			sessionFile: transcript,
			finishedAt: Date.now() - 60_000,
		});
		// The resumed attempt points at its ancestor's transcript while its own
		// attempt is still live, exactly as a reload sees an in-flight resume.
		const resumed = runFixture(agentDir, {
			id: "resumed",
			status: "running",
			mode: "resume",
			runDir: resumedDir,
			resultPath: path.join(resumedDir, "result.json"),
			sessionFile: transcript,
			resumeOf: "ancestor",
			attempt: 2,
			createdAt: Date.now() - 10_000,
		});
		await seedSession(agentDir, [ancestor, resumed], []);

		const h = await createHarness({ maxConcurrent: "4" });
		try {
			const cleaned = await h.call("subagent_clean", { delete_files: true });
			assert.match(cleaned.text, /Kept 1 run dir\(s\) that still hold the session file of a live run: ancestor/);
			assert.equal(existsSync(ancestorDir), true, "the ancestor run dir is retained");
			assert.equal(existsSync(transcript), true, "the in-use transcript survives cleanup");
			assert.ok(existsSync(resumedDir), "the live resumed attempt's dir is skipped as live");
		} finally {
			await h.shutdown();
		}
	});
});

test("a controlled plans.json write failure leaves a partial write that a fresh instance recovers", async () => {
	await withTempAgentDir(async (agentDir) => {
		const usageA: RunUsage = {
			input: 100,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 120,
			cost: 0.01,
			turns: 1,
		};
		const oldPlan = planFixture("plan-partial-write", [
			{ id: "a", status: "running", runIds: ["run-a"], attempts: 1 },
			{ id: "b", dependsOn: ["a"] },
		]);
		const oldRun = runFixture(agentDir, {
			id: "run-a",
			status: "running",
			planId: oldPlan.id,
			stepId: "a",
		});
		const oldWriter = createPersistenceCoordinator({
			getAgentDir: () => agentDir,
			getRuns: () => [oldRun],
			getPlans: () => [oldPlan],
		});
		await oldWriter.openSession(SESSION_ID);
		await oldWriter.persist();

		// The next write replaces runs.json with the completed run, then fails
		// before replacing plans.json, exactly the crash window between renames.
		const newPlan = planFixture("plan-partial-write", [
			{ id: "a", status: "completed", runIds: ["run-a"], attempts: 1 },
			{ id: "b", dependsOn: ["a"] },
		]);
		const newRun = runFixture(agentDir, {
			id: "run-a",
			status: "completed",
			planId: newPlan.id,
			stepId: "a",
			usage: usageA,
			finishedAt: Date.now() - 1_000,
		});
		const failedWrites: string[] = [];
		const errors: string[] = [];
		const failingWriter = createPersistenceCoordinator({
			getAgentDir: () => agentDir,
			getRuns: () => [newRun],
			getPlans: () => [newPlan],
			writeIndexAtomic: async (filePath, value) => {
				if (path.basename(filePath) === "plans.json") {
					failedWrites.push(filePath);
					throw new Error("simulated crash before plans replacement");
				}
				await writeJsonAtomic(filePath, value);
			},
			logError: (message) => errors.push(message),
		});
		await failingWriter.openSession(SESSION_ID);
		await failingWriter.persist();

		assert.equal(failedWrites.length, 1, "the plans replacement was attempted after runs.json was written");
		assert.match(errors[0] ?? "", /Failed to persist runs: simulated crash before plans replacement/);
		assert.equal((await readRunsFrom(agentDir))[0]?.status, "completed", "runs.json was replaced first");
		assert.equal((await readPlansFrom(agentDir))[0]?.steps[0]?.status, "running", "plans.json is still the older index");

		const h = await createHarness({ maxConcurrent: "4" });
		try {
			const resumed = await waitForPlan(
				agentDir,
				(candidate) => stepOf(candidate, "b").status === "running",
				"the fresh instance never resumed the dependent step after the partial write",
			);
			assert.equal(stepOf(resumed, "a").status, "completed");
			assert.deepEqual(stepOf(resumed, "a").runIds, ["run-a"]);
			assert.equal(stepOf(resumed, "a").attempts, 1);
			assert.equal(resumed.usage?.input, 100, "usage is derived once from the adopted completed run");
			const runsAfterReload = await readRunsFrom(agentDir);
			assert.equal(runsAfterReload.filter((run) => run.stepId === "a").length, 1, "the completed step is never relaunched");
			assert.equal(runsAfterReload.filter((run) => run.stepId === "b").length, 1, "the dependent step starts once");
		} finally {
			await h.shutdown();
		}
	});
});
