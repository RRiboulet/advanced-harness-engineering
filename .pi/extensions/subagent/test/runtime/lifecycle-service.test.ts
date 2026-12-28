// Unit tests for the SUB-09 owners: the run identity registry, the validated
// lifecycle service and the worker/transcript owner.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { RunRecord } from "../../domain/run.ts";
import { createRunLifecycleService } from "../../lifecycle.ts";
import { createRunRegistry } from "../../registry.ts";
import { createWorkerOwner, runDirOwnsLiveTranscript } from "../../worker-owner.ts";

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
	return {
		id: "run-1",
		task: "test",
		cwd: "/workspace",
		provider: "example",
		model: "model",
		thinking: "medium",
		tmuxSession: "pi-agent-run-1",
		tmuxTarget: "pi-agent-run-1:0.0",
		attachCommand: "",
		runDir: "/tmp/runs/run-1",
		resultPath: "/tmp/runs/run-1/result.json",
		trusted: false,
		status: "queued",
		createdAt: 1,
		...overrides,
	};
}

test("lifecycle service validates transitions and distinguishes wait completion from worker settlement", () => {
	const lifecycle = createRunLifecycleService();
	const run = makeRun();

	assert.equal(lifecycle.isWaitComplete(run), false);
	assert.equal(lifecycle.start(run), true);
	assert.equal(run.status, "running");
	assert.equal(lifecycle.isWaitComplete(run), false);

	assert.equal(lifecycle.interrupt(run), true);
	assert.equal(run.status, "interrupted");
	assert.equal(lifecycle.isWaitComplete(run), true, "an interrupt completes a wait");
	assert.equal(lifecycle.isSettled(run), false, "but the interrupted run still owns a child");

	assert.equal(lifecycle.resumeInterrupted(run), true);
	assert.equal(run.status, "running");
	assert.equal(lifecycle.isWaitComplete(run), false);

	assert.equal(lifecycle.interrupt(run), true);
	assert.equal(run.status, "interrupted");
	assert.equal(lifecycle.cancel(run), true);
	assert.equal(lifecycle.isWaitComplete(run), true);
	assert.equal(lifecycle.isSettled(run), true);

	assert.equal(lifecycle.canTransition("cancelled", "running"), false);
	assert.throws(() => lifecycle.transition(run, "running"), /Invalid run lifecycle transition/);
	assert.equal(run.status, "cancelled", "a rejected transition must not mutate status");
	assert.equal(lifecycle.cancel(run), false, "terminal runs cannot be cancelled twice by the service");
});

test("lifecycle service refuses to mark a rejected prompt's interrupted run running without a valid resume", () => {
	const lifecycle = createRunLifecycleService();
	const run = makeRun({ status: "interrupted" });
	assert.equal(lifecycle.resumeInterrupted(run), true);
	assert.equal(run.status, "running");
	// A terminal completed run cannot be moved back to running by a late prompt.
	const done = makeRun({ id: "run-2", status: "completed" });
	assert.equal(lifecycle.resumeInterrupted(done), false);
	assert.equal(done.status, "completed");
});

test("registry tracks run identity while the worker owner tracks handles and transcript occupancy", () => {
	const registry = createRunRegistry();
	const workers = createWorkerOwner(registry);
	const lifecycle = createRunLifecycleService();
	const run = makeRun({
		status: "running",
		runDir: "/tmp/runs/ancestor",
		sessionFile: "/tmp/runs/ancestor/session/standalone.jsonl",
	});
	registry.register(run);

	assert.equal(registry.get(run.id), run);
	assert.equal(registry.has(run.id), true);
	assert.deepEqual([...registry.values()], [run]);

	const handle = { alive: true, getSnapshot: () => undefined } as never;
	workers.attach(run.id, handle);
	assert.equal(workers.getHandle(run.id), handle);
	assert.equal(workers.hasLiveHandle(run.id), true);
	assert.equal(workers.occupiesSlot(run), true);
	assert.equal(workers.occupancy(run).liveHandle, true);

	lifecycle.interrupt(run);
	assert.equal(lifecycle.isWaitComplete(run), true);
	assert.equal(workers.occupancy(run).slotOccupied, true);
	assert.equal(workers.occupancy(run).transcriptOccupied, true);
	assert.equal(workers.occupancy(run).liveHandle, true);

	assert.equal(workers.claimTranscript(run.sessionFile!), true);
	assert.equal(workers.claimTranscript(run.sessionFile!), false);
	assert.equal(workers.findTranscriptUser(run.sessionFile!, "other-run")?.id, run.id);
	assert.equal(workers.findTranscriptUser(run.sessionFile!, run.id), undefined);
	workers.releaseTranscript(run.sessionFile!);
	assert.equal(workers.isTranscriptClaimed(run.sessionFile!), false);

	const ancestor = makeRun({ id: "ancestor", status: "completed", runDir: "/tmp/runs/ancestor" });
	registry.register(ancestor);
	assert.equal(runDirOwnsLiveTranscript(ancestor, registry.values()), true);
	assert.equal(workers.runDirOwnsLiveTranscript(ancestor), true);

	lifecycle.cancel(run);
	assert.equal(workers.occupiesSlot(run), false);
	assert.equal(workers.occupancy(run).transcriptOccupied, false);
	workers.detach(run.id);
	assert.equal(workers.getHandle(run.id), undefined);
	assert.equal(registry.delete(run.id), true);
	assert.equal(registry.has(run.id), false);
});
