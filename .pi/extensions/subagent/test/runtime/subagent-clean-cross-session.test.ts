// Cross-session live-transcript safety and foreign runs.json pruning for
// `subagent_clean({ all_sessions: true, delete_files: true })`.
//
// Risk covered: previously `runDirOwnsLiveTranscript` only inspected the current
// session's in-memory `runs` map, so cleaning across sessions could delete a
// run directory whose transcript was still open in another session's live run.
// Additionally, deleting foreign runs left stale entries in foreign sessions'
// `runs.json` files (and re-parsing the current session's `runs.json` skipped
// `runs.delete(run.id)` due to object identity).

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import { __test__, type RunRecord } from "../../index.ts";
import { waitFor, withTempAgentDir } from "../helpers.ts";
import { SESSION_ID, createHarness, withHarness } from "../support/lifecycle-harness.ts";

function makeRecord(overrides: Partial<RunRecord> & { id: string; runDir: string }): RunRecord {
	return {
		task: "cross-session task",
		cwd: "/tmp",
		provider: "example",
		model: "example/test",
		thinking: "medium",
		tmuxSession: `pi-agent-${overrides.id.slice(0, 8)}`,
		tmuxTarget: `pi-agent-${overrides.id.slice(0, 8)}:0.0`,
		attachCommand: "pi --attach-subagent test",
		captureCommand: "tmux capture-pane -p",
		resultPath: path.join(overrides.runDir, "result.json"),
		trusted: true,
		status: "completed",
		createdAt: Date.now() - 10_000,
		...overrides,
	};
}

test("runDirOwnsLiveTranscript checks any Iterable<RunRecord> across sessions", () => {
	const ancestor = makeRecord({
		id: "foreign-ancestor",
		runDir: "/tmp/runs/session-a/foreign-ancestor",
		status: "completed",
	});
	const liveForeign = makeRecord({
		id: "foreign-live",
		runDir: "/tmp/runs/session-b/foreign-live",
		status: "running",
		sessionFile: "/tmp/runs/session-a/foreign-ancestor/session/fork.jsonl",
	});

	assert.equal(__test__.runDirOwnsLiveTranscript(ancestor, [ancestor, liveForeign]), true);

	liveForeign.status = "completed";
	assert.equal(__test__.runDirOwnsLiveTranscript(ancestor, [ancestor, liveForeign]), false);
});

test("subagent_clean all_sessions retains foreign live transcripts and prunes removed foreign runs.json", async () => {
	await withHarness({ sessionManager: "liveBranch" }, async (h, agentDir) => {
		const runsRoot = path.join(agentDir, "tmux-subagents");
		const foreignSessionA = "11111111-1111-4111-8111-111111111111";
		const foreignSessionB = "22222222-2222-4222-8222-222222222222";
		const foreignDirA = path.join(runsRoot, foreignSessionA);
		const foreignDirB = path.join(runsRoot, foreignSessionB);

		// Foreign session A has:
		// 1) a completed ancestor whose transcript is still used by a live run in foreign session B
		// 2) an unrelated completed run that should be deleted and pruned from A's runs.json
		const ancestorRunDir = path.join(foreignDirA, "ancestor-a");
		const ancestorTranscript = path.join(ancestorRunDir, "session", "fork.jsonl");
		const staleRunDirA = path.join(foreignDirA, "stale-a");
		const staleTranscriptA = path.join(staleRunDirA, "session", "standalone.jsonl");

		await mkdir(path.dirname(ancestorTranscript), { recursive: true });
		await writeFile(ancestorTranscript, '{"type":"session"}\n', "utf8");
		await mkdir(path.dirname(staleTranscriptA), { recursive: true });
		await writeFile(staleTranscriptA, '{"type":"session"}\n', "utf8");

		const foreignAncestor = makeRecord({
			id: "ancestor-a",
			runDir: ancestorRunDir,
			status: "completed",
			finishedAt: Date.now() - 10_000,
			sessionFile: ancestorTranscript,
		});
		const foreignStaleA = makeRecord({
			id: "stale-a",
			runDir: staleRunDirA,
			status: "completed",
			finishedAt: Date.now() - 10_000,
			sessionFile: staleTranscriptA,
		});
		const foreignIndexA = path.join(foreignDirA, "runs.json");
		await writeFile(foreignIndexA, JSON.stringify([foreignAncestor, foreignStaleA], null, 2), "utf8");

		// Foreign session B has:
		// 1) an interrupted run holding foreignAncestor's transcript open
		// 2) a completed run that should be deleted and pruned (leaving [foreignLiveB])
		const liveRunDirB = path.join(foreignDirB, "live-b");
		const staleRunDirB = path.join(foreignDirB, "stale-b");
		await mkdir(liveRunDirB, { recursive: true });
		await mkdir(staleRunDirB, { recursive: true });

		const foreignLiveB = makeRecord({
			id: "live-b",
			runDir: liveRunDirB,
			status: "interrupted",
			sessionFile: ancestorTranscript,
		});
		const foreignStaleB = makeRecord({
			id: "stale-b",
			runDir: staleRunDirB,
			status: "failed",
			finishedAt: Date.now() - 10_000,
		});
		const foreignIndexB = path.join(foreignDirB, "runs.json");
		await writeFile(foreignIndexB, JSON.stringify([foreignLiveB, foreignStaleB], null, 2), "utf8");

		// Current session also has one completed run and one running run; the completed one must be pruned too.
		const localDone = (await h.call("subagent", { task: "local done" })).details as unknown as RunRecord;
		const localLive = (await h.call("subagent", { task: "local live" })).details as unknown as RunRecord;
		await h.completeRun(localDone, { output: "done" });

		const cleaned = await h.call("subagent_clean", { all_sessions: true, delete_files: true });
		assert.match(cleaned.text, /deleted 3 run dir\(s\)/, cleaned.text);
		assert.match(cleaned.text, /still hold the session file of a live run: ancestor-a/, cleaned.text);

		// Retained ancestor and its transcript survive on disk; stale dirs are deleted.
		assert.ok(existsSync(ancestorRunDir), "foreign ancestor runDir must be retained");
		assert.ok(existsSync(ancestorTranscript), "foreign ancestor transcript must survive");
		assert.ok(existsSync(liveRunDirB), "live foreign runDir must survive");
		assert.equal(existsSync(staleRunDirA), false, "stale foreign A runDir must be deleted");
		assert.equal(existsSync(staleRunDirB), false, "stale foreign B runDir must be deleted");
		assert.equal(existsSync(localDone.runDir), false, "local finished runDir must be deleted");

		// Foreign runs.json files must be pruned cleanly, keeping retained/live records.
		const persistedA = JSON.parse(await readFile(foreignIndexA, "utf8")) as RunRecord[];
		assert.deepEqual(
			persistedA.map((r) => r.id),
			["ancestor-a"],
		);
		const persistedB = JSON.parse(await readFile(foreignIndexB, "utf8")) as RunRecord[];
		assert.deepEqual(
			persistedB.map((r) => r.id),
			["live-b"],
		);

		// Current session's in-memory and persisted runs must also have pruned localDone and kept localLive.
		const localPersisted = await h.readRuns();
		assert.deepEqual(
			localPersisted.map((r) => r.id),
			[localLive.id],
		);
	});
});

test("subagent_clean all_sessions protects current session ancestor used by foreign live run and empties pruned foreign runs.json", async () => {
	await withHarness({ sessionManager: "liveBranch" }, async (h, agentDir) => {
		const runsRoot = path.join(agentDir, "tmux-subagents");
		const foreignSessionC = "33333333-3333-4333-8333-333333333333";
		const foreignSessionD = "44444444-4444-4444-8444-444444444444";
		const foreignDirC = path.join(runsRoot, foreignSessionC);
		const foreignDirD = path.join(runsRoot, foreignSessionD);

		// Current session completed forked run.
		const localAncestor = (await h.call("subagent", { task: "local ancestor", handoff: "fork" }))
			.details as unknown as RunRecord;
		await h.completeRun(localAncestor, { output: "ok" });

		// Foreign session C has a running run whose transcript is inside localAncestor.runDir.
		const foreignLiveC = makeRecord({
			id: "foreign-live-c",
			runDir: path.join(foreignDirC, "foreign-live-c"),
			status: "running",
			sessionFile: localAncestor.sessionFile,
		});
		await mkdir(foreignLiveC.runDir, { recursive: true });
		const foreignIndexC = path.join(foreignDirC, "runs.json");
		await writeFile(foreignIndexC, JSON.stringify([foreignLiveC], null, 2), "utf8");

		// Foreign session D has only one completed run; cleaning it leaves runs.json as [].
		const foreignDoneD = makeRecord({
			id: "foreign-done-d",
			runDir: path.join(foreignDirD, "foreign-done-d"),
			status: "completed",
			finishedAt: Date.now() - 10_000,
		});
		await mkdir(foreignDoneD.runDir, { recursive: true });
		const foreignIndexD = path.join(foreignDirD, "runs.json");
		await writeFile(foreignIndexD, JSON.stringify([foreignDoneD], null, 2), "utf8");

		const cleaned = await h.call("subagent_clean", { all_sessions: true, delete_files: true });
		assert.match(cleaned.text, /deleted 1 run dir\(s\)/, cleaned.text);
		assert.match(cleaned.text, new RegExp(`still hold the session file of a live run: ${localAncestor.id}`), cleaned.text);

		assert.ok(existsSync(localAncestor.runDir), "local ancestor runDir must survive when foreign run holds its transcript");
		assert.ok(existsSync(localAncestor.sessionFile as string));
		assert.equal(existsSync(foreignDoneD.runDir), false, "foreign D finished runDir must be deleted");

		// Foreign C was untouched; foreign D's runs.json was pruned to [].
		const persistedC = JSON.parse(await readFile(foreignIndexC, "utf8")) as RunRecord[];
		assert.deepEqual(
			persistedC.map((r) => r.id),
			["foreign-live-c"],
		);
		const persistedD = JSON.parse(await readFile(foreignIndexD, "utf8")) as RunRecord[];
		assert.deepEqual(persistedD, []);

		// Local ancestor stays in current session runs.
		assert.deepEqual(
			(await h.readRuns()).map((r) => r.id),
			[localAncestor.id],
		);
	});
});

test("subagent_clean all_sessions preserves foreign runs appended concurrently while cleanup is in flight", async () => {
	await withHarness({ sessionManager: "liveBranch" }, async (h, agentDir) => {
		const runsRoot = path.join(agentDir, "tmux-subagents");
		const foreignSession = "55555555-5555-4555-8555-555555555555";
		const foreignDir = path.join(runsRoot, foreignSession);
		const staleRunDir = path.join(foreignDir, "stale-e");
		const concurrentRunDir = path.join(foreignDir, "concurrent-e");
		await mkdir(staleRunDir, { recursive: true });
		await mkdir(concurrentRunDir, { recursive: true });

		const staleRun = makeRecord({
			id: "stale-e",
			runDir: staleRunDir,
			status: "completed",
			finishedAt: Date.now() - 10_000,
		});
		const concurrentRun = makeRecord({
			id: "concurrent-e",
			runDir: concurrentRunDir,
			status: "running",
			createdAt: Date.now(),
		});
		const foreignIndex = path.join(foreignDir, "runs.json");
		await writeFile(foreignIndex, JSON.stringify([staleRun], null, 2), "utf8");

		await writeFile(foreignIndex, JSON.stringify([staleRun, concurrentRun], null, 2), "utf8");

		const cleaned = await h.call("subagent_clean", { all_sessions: true, delete_files: true });
		assert.match(cleaned.text, /deleted 1 run dir\(s\)/, cleaned.text);
		assert.equal(existsSync(staleRunDir), false, "stale foreign runDir must be deleted");
		assert.ok(existsSync(concurrentRunDir), "concurrently launched foreign runDir must survive");

		const persisted = JSON.parse(await readFile(foreignIndex, "utf8")) as RunRecord[];
		assert.deepEqual(
			persisted.map((r) => r.id),
			["concurrent-e"],
		);
	});
});

test("subagent_clean all_sessions cleans stale runs across both subagents/ and legacy tmux-subagents/", async () => {
	await withHarness({ sessionManager: "liveBranch" }, async (h, agentDir) => {
		const canonicalSession = "66666666-6666-4666-8666-666666666666";
		const legacySession = "77777777-7777-4777-8777-777777777777";
		const canonicalRunDir = path.join(agentDir, "subagents", canonicalSession, "stale-canon");
		const legacyRunDir = path.join(agentDir, "tmux-subagents", legacySession, "stale-legacy");
		await mkdir(canonicalRunDir, { recursive: true });
		await mkdir(legacyRunDir, { recursive: true });

		const canonRun = makeRecord({ id: "stale-canon", runDir: canonicalRunDir, status: "completed", finishedAt: Date.now() - 10_000 });
		const legacyRun = makeRecord({ id: "stale-legacy", runDir: legacyRunDir, status: "completed", finishedAt: Date.now() - 10_000 });

		const canonIndex = path.join(agentDir, "subagents", canonicalSession, "runs.json");
		const legacyIndex = path.join(agentDir, "tmux-subagents", legacySession, "runs.json");
		await writeFile(canonIndex, JSON.stringify([canonRun]), "utf8");
		await writeFile(legacyIndex, JSON.stringify([legacyRun]), "utf8");

		const cleaned = await h.call("subagent_clean", { all_sessions: true, delete_files: true });
		assert.match(cleaned.text, /deleted 2 run dir\(s\)/, cleaned.text);
		assert.equal(existsSync(canonicalRunDir), false);
		assert.equal(existsSync(legacyRunDir), false);
	});
});

test("subagent_clean all_sessions does not double-count active session loaded from legacy tmux-subagents/", async () => {
	await withTempAgentDir(async (agentDir) => {
		const legacySessionDir = path.join(agentDir, "tmux-subagents", SESSION_ID);
		const legacyRunDir = path.join(legacySessionDir, "legacy-active-run");
		await mkdir(legacyRunDir, { recursive: true });
		const legacyRun = makeRecord({
			id: "legacy-active-run",
			runDir: legacyRunDir,
			status: "completed",
			finishedAt: Date.now() - 10_000,
		});
		await writeFile(path.join(legacySessionDir, "runs.json"), JSON.stringify([legacyRun]), "utf8");

		const h = await createHarness({ sessionManager: "liveBranch" });
		try {
			const cleaned = await h.call("subagent_clean", { all_sessions: true, delete_files: true });
			assert.match(cleaned.text, /Cleaned 1 settled run\(s\), deleted 1 run dir\(s\), skipped 0\./, cleaned.text);
			assert.equal(existsSync(legacyRunDir), false);
			assert.deepEqual(await h.readRuns(), []);
		} finally {
			await h.shutdown();
		}
	});
});

test("subagent_clean all_sessions deduplicates foreign runs across subagents/ and legacy tmux-subagents/ with canonical winning", async () => {
	await withHarness({ sessionManager: "liveBranch" }, async (h, agentDir) => {
		const foreignSession = "88888888-8888-4888-8888-888888888888";
		const sharedRunDir = path.join(agentDir, "tmux-subagents", foreignSession, "shared-run");
		await mkdir(sharedRunDir, { recursive: true });

		// Canonical has settled status "completed"; legacy has stale "running".
		const canonicalRun = makeRecord({
			id: "shared-run",
			runDir: sharedRunDir,
			status: "completed",
			finishedAt: Date.now() - 10_000,
		});
		const legacyRun = makeRecord({
			id: "shared-run",
			runDir: sharedRunDir,
			status: "running",
		});

		const canonIndex = path.join(agentDir, "subagents", foreignSession, "runs.json");
		const legacyIndex = path.join(agentDir, "tmux-subagents", foreignSession, "runs.json");
		await mkdir(path.dirname(canonIndex), { recursive: true });
		await writeFile(canonIndex, JSON.stringify([canonicalRun]), "utf8");
		await writeFile(legacyIndex, JSON.stringify([legacyRun]), "utf8");

		const cleaned = await h.call("subagent_clean", { all_sessions: true, delete_files: true });
		assert.match(cleaned.text, /Cleaned 1 settled run\(s\), deleted 1 run dir\(s\), skipped 0\./, cleaned.text);
		assert.equal(existsSync(sharedRunDir), false);
		const canonAfter = JSON.parse(await readFile(canonIndex, "utf8")) as RunRecord[];
		assert.deepEqual(canonAfter, []);
	});
});

test("subagent_clean all_sessions does not resurface legacy foreign runs on a second clean after canonical is pruned", async () => {
	await withHarness({ sessionManager: "liveBranch" }, async (h, agentDir) => {
		const foreignSession = "99999999-9999-4999-8999-999999999999";
		const sharedRunDir = path.join(agentDir, "subagents", foreignSession, "resurface-run");
		await mkdir(sharedRunDir, { recursive: true });

		// Canonical has settled status "completed"; legacy has stale "running".
		const canonicalRun = makeRecord({
			id: "resurface-run",
			runDir: sharedRunDir,
			status: "completed",
			finishedAt: Date.now() - 10_000,
		});
		const legacyRun = makeRecord({
			id: "resurface-run",
			runDir: sharedRunDir,
			status: "running",
		});

		const canonIndex = path.join(agentDir, "subagents", foreignSession, "runs.json");
		const legacyIndex = path.join(agentDir, "tmux-subagents", foreignSession, "runs.json");
		await mkdir(path.dirname(canonIndex), { recursive: true });
		await mkdir(path.dirname(legacyIndex), { recursive: true });
		await writeFile(canonIndex, JSON.stringify([canonicalRun]), "utf8");
		await writeFile(legacyIndex, JSON.stringify([legacyRun]), "utf8");

		const firstClean = await h.call("subagent_clean", { all_sessions: true, delete_files: true });
		assert.match(firstClean.text, /Cleaned 1 settled run\(s\), deleted 1 run dir\(s\), skipped 0\./, firstClean.text);
		assert.equal(existsSync(sharedRunDir), false);

		const secondClean = await h.call("subagent_clean", { all_sessions: true, delete_files: true });
		assert.match(secondClean.text, /Cleaned 0 settled run\(s\), deleted 0 run dir\(s\), skipped 0\./, secondClean.text);
	});
});
