// Persistence coordinator (SUB-08, R6): serialization, ordered writes,
// concurrency of the write chain, reload sequencing and legacy fallback.
// The runtime's lifecycle tests cover integration; these pin the coordinator
// contract directly with an isolated session directory and an injected writer.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import type { RunRecord } from "../../domain/run.ts";
import type { PlanRecord } from "../../plan.ts";
import {
	RUNS_DIR,
	createPersistenceCoordinator,
	readIndexWithLegacyFallback,
	writeJsonAtomic,
} from "../../persistence/coordinator.ts";
import { waitFor, withTempAgentDir } from "../helpers.ts";

const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function sessionDir(agentDir: string): string {
	return path.join(agentDir, RUNS_DIR, SESSION_ID);
}

function runFixture(id: string, overrides: Partial<RunRecord> = {}): RunRecord {
	return {
		id,
		task: `task ${id}`,
		cwd: "/tmp",
		provider: "example",
		model: "parent/model",
		thinking: "medium",
		tmuxSession: `pi-agent-${id}`,
		tmuxTarget: `pi-agent-${id}:0.0`,
		attachCommand: "",
		runDir: `/tmp/${id}`,
		resultPath: `/tmp/${id}/result.json`,
		trusted: false,
		status: "running",
		createdAt: 1_000,
		...overrides,
	};
}

function planFixture(overrides: Partial<PlanRecord> = {}): PlanRecord {
	return {
		id: "plan-1",
		policy: "continue",
		status: "running",
		createdAt: 1_000,
		steps: [
			{
				id: "a",
				task: "task a",
				cwd: "/tmp",
				provider: "example",
				model: "parent/model",
				thinking: "medium",
				handoff: "standalone",
				trusted: false,
				dependsOn: [],
				retries: 0,
				attempts: 1,
				status: "running",
				runIds: ["run-a"],
			},
		],
		...overrides,
	};
}

test("persist writes runs.json before plans.json, syncs plan usage once and snapshots at call time", async () => {
	await withTempAgentDir(async (agentDir) => {
		const runA = runFixture("run-a", {
			planId: "plan-1",
			stepId: "a",
			usage: {
				input: 100,
				output: 20,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 120,
				cost: 0.01,
				turns: 1,
			},
		});
		const runs = [runA];
		const plans = [planFixture()];
		const calls: { file: string; value: unknown }[] = [];
		const coordinator = createPersistenceCoordinator({
			getAgentDir: () => agentDir,
			getRuns: () => runs,
			getPlans: () => plans,
			writeIndexAtomic: async (filePath, value) => {
				calls.push({ file: path.basename(filePath), value: JSON.parse(JSON.stringify(value)) });
				await writeJsonAtomic(filePath, value);
			},
		});
		await coordinator.openSession(SESSION_ID);
		assert.equal(coordinator.sessionId, SESSION_ID);
		assert.equal(coordinator.sessionRunsDir, sessionDir(agentDir));

		const first = coordinator.persist();
		// The snapshot is captured synchronously at persist-call time.
		runs.push(runFixture("run-b"));
		await first;

		assert.deepEqual(calls.map((call) => call.file), ["runs.json", "plans.json"], "runs.json is replaced before plans.json");
		const runsPath = path.join(sessionDir(agentDir), "runs.json");
		const plansPath = path.join(sessionDir(agentDir), "plans.json");
		const rawRuns = await readFile(runsPath, "utf8");
		assert.equal(rawRuns, `${JSON.stringify([runA], null, 2)}\n`);
		assert.equal((await stat(runsPath)).mode & 0o777, 0o600, "index files keep the restrictive mode");
		assert.deepEqual((JSON.parse(rawRuns) as RunRecord[]).map((run) => run.id), ["run-a"]);
		const firstPlan = calls.find((call) => call.file === "plans.json")?.value as PlanRecord[];
		assert.equal(firstPlan[0]?.usage?.input, 100, "plan usage is derived from its run before serialization");

		await coordinator.persist();
		const persistedPlans = JSON.parse(await readFile(plansPath, "utf8")) as PlanRecord[];
		assert.equal(persistedPlans[0]?.usage?.input, 100, "a repeated persist does not double plan usage");
		assert.deepEqual((JSON.parse(await readFile(runsPath, "utf8")) as RunRecord[]).map((run) => run.id), ["run-a", "run-b"]);
	});
});

test("concurrent persist calls remain serialized in call order", async () => {
	await withTempAgentDir(async (agentDir) => {
		const runs = [runFixture("run-a")];
		let releaseFirst!: () => void;
		const firstWriteGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const writes: { file: string; runIds?: string[] }[] = [];
		const coordinator = createPersistenceCoordinator({
			getAgentDir: () => agentDir,
			getRuns: () => runs,
			getPlans: () => [],
			writeIndexAtomic: async (filePath, value) => {
				const file = path.basename(filePath);
				writes.push({
					file,
					...(file === "runs.json" ? { runIds: (value as RunRecord[]).map((run) => run.id) } : {}),
				});
				if (writes.length === 1) await firstWriteGate;
				await writeJsonAtomic(filePath, value);
			},
		});
		await coordinator.openSession(SESSION_ID);

		const first = coordinator.persist();
		await waitFor(() => writes.length === 1);
		runs.push(runFixture("run-b"));
		const second = coordinator.persist();
		try {
			await new Promise((resolve) => setTimeout(resolve, 20));
			assert.deepEqual(writes.map((write) => write.file), ["runs.json"], "no second write starts while the first persist is in flight");
			assert.deepEqual(writes[0]?.runIds, ["run-a"], "the blocked persist kept its call-time snapshot");
		} finally {
			releaseFirst();
			await Promise.allSettled([first, second]);
		}

		assert.deepEqual(
			writes.map((write) => write.file),
			["runs.json", "plans.json", "runs.json", "plans.json"],
			"each persist writes runs then plans, and the second persists only after the first finishes",
		);
		assert.deepEqual(writes[0]?.runIds, ["run-a"]);
		assert.deepEqual(writes[2]?.runIds, ["run-a", "run-b"]);
	});
});

test("reload reads plans before runs, persists normalized runs before reconciling, and reconciles once", async () => {
	await withTempAgentDir(async (agentDir) => {
		const dir = sessionDir(agentDir);
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const aborted = runFixture("run-a", { rpcTerminatedOnShutdown: true });
		await writeFile(path.join(dir, "runs.json"), JSON.stringify([aborted]), "utf8");
		await writeFile(path.join(dir, "plans.json"), JSON.stringify([planFixture()]), "utf8");

		const events: string[] = [];
		const writes: { file: string; value: unknown }[] = [];
		const restoredRuns: RunRecord[] = [];
		const restoredPlans: PlanRecord[] = [];
		const coordinator = createPersistenceCoordinator({
			getAgentDir: () => agentDir,
			getRuns: () => restoredRuns,
			getPlans: () => restoredPlans,
			writeIndexAtomic: async (filePath, value) => {
				events.push(`write:${path.basename(filePath)}`);
				writes.push({ file: path.basename(filePath), value });
				await writeJsonAtomic(filePath, value);
			},
		});
		await coordinator.openSession(SESSION_ID);
		let reconciles = 0;
		const hooks = {
			restorePlan: (plan: PlanRecord) => {
				events.push(`plan:${plan.id}`);
				restoredPlans.push(plan);
			},
			restoreRun: (run: RunRecord) => {
				events.push(`run:${run.id}`);
				delete run.rpcTerminatedOnShutdown;
				run.status = "failed";
				restoredRuns.push(run);
				return true;
			},
			reconcile: async () => {
				reconciles += 1;
				events.push("reconcile");
			},
		};
		await coordinator.reload(hooks);
		assert.deepEqual(events, [
			"plan:plan-1",
			"run:run-a",
			"write:runs.json",
			"write:plans.json",
			"reconcile",
		]);
		const normalized = (writes[0]?.value as RunRecord[])[0];
		assert.equal(normalized?.status, "failed", "mutating restoreRun is persisted before reconcile");

		await coordinator.reload(hooks);
		assert.equal(reconciles, 1, "reload reconciliation is one-shot");
		assert.deepEqual(events.slice(-1), ["reconcile"]);
	});
});

test("readIndexWithLegacyFallback uses the legacy path only when the canonical index is missing", async () => {
	await withTempAgentDir(async (agentDir) => {
		const canonical = path.join(agentDir, "canonical.json");
		const legacy = path.join(agentDir, "legacy.json");
		await writeFile(legacy, JSON.stringify([{ id: "legacy" }]), "utf8");
		assert.deepEqual(await readIndexWithLegacyFallback(canonical, legacy), [{ id: "legacy" }]);

		await writeFile(canonical, "{not json", "utf8");
		assert.equal(await readIndexWithLegacyFallback(canonical, legacy), undefined, "a malformed canonical index does not fall back");

		await writeFile(canonical, JSON.stringify([{ id: "canonical" }]), "utf8");
		assert.deepEqual(await readIndexWithLegacyFallback(canonical, legacy), [{ id: "canonical" }]);
		assert.deepEqual(await readIndexWithLegacyFallback(canonical, ""), [{ id: "canonical" }]);
		assert.equal(await readIndexWithLegacyFallback(path.join(agentDir, "missing.json"), ""), undefined);
	});
});

test("gcRunDirectories removes expired foreign session directories and preserves the active session", async () => {
	await withTempAgentDir(async (agentDir) => {
		const currentCanonical = path.join(agentDir, "subagents", SESSION_ID);
		const currentLegacy = path.join(agentDir, "tmux-subagents", SESSION_ID);
		const staleCanonical = path.join(agentDir, "subagents", "stale-session");
		const staleLegacy = path.join(agentDir, "tmux-subagents", "stale-legacy");
		const freshForeign = path.join(agentDir, "subagents", "fresh-session");
		for (const dir of [currentCanonical, currentLegacy, staleCanonical, staleLegacy, freshForeign]) {
			await mkdir(dir, { recursive: true, mode: 0o700 });
		}
		const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
		for (const dir of [currentCanonical, currentLegacy, staleCanonical, staleLegacy]) {
			await utimes(dir, old, old);
		}
		const coordinator = createPersistenceCoordinator({
			getAgentDir: () => agentDir,
			getRuns: () => [],
			getPlans: () => [],
		});
		await coordinator.openSession(SESSION_ID);
		await coordinator.gcRunDirectories(7);

		assert.equal(existsSync(staleCanonical), false, "expired foreign canonical session dir is removed");
		assert.equal(existsSync(staleLegacy), false, "expired foreign legacy session dir is removed");
		assert.equal(existsSync(currentCanonical), true, "the active session's canonical dir is preserved even when old");
		assert.equal(existsSync(currentLegacy), true, "the active session's legacy dir is preserved even when old");
		assert.equal(existsSync(freshForeign), true, "a fresh foreign session dir is preserved");
	});
});
