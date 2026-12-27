// R10: isolated real Pi worker startup smoke test.
//
// This is a final-gate/CI smoke, not a model integration test: it launches the
// real `pi --mode rpc` executable from a temporary workspace and agent dir,
// uses a deterministic local provider extension (no credentials or paid
// inference), and exercises registration, RPC request and response, settlement
// and process teardown. The R5 removed-standalone-RTK case is included.
// Missing prerequisites, startup failure, timeout or leaked workers all fail
// this smoke.

import assert from "node:assert/strict";
import { test } from "node:test";

import { BUNDLED_RTK_PATH, SMOKE_REPLY, runWorkerStartupSmoke } from "../support/worker-startup-fixture.ts";

function processAlive(pid: number | undefined): boolean {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

function cleanupIfAlive(pid: number | undefined): void {
	if (!processAlive(pid)) return;
	try {
		process.kill(-pid!, "SIGKILL");
	} catch {
		try {
			process.kill(pid!, "SIGKILL");
		} catch {
			// already gone
		}
	}
}

test("real Pi worker completes registration, RPC request/response and teardown with a removed optional RTK path", async () => {
	const result = await runWorkerStartupSmoke({
		timeoutMs: 60_000,
		withRemovedStandaloneRtk: true,
	});
	try {
		assert.equal(result.ok, true, result.error);
		assert.equal(result.settledStatus, "completed");
		assert.equal(result.output, SMOKE_REPLY);
		assert.ok(result.sessionId, "worker reported a session id after RPC initialization");

		assert.ok(result.rpcRequests.length > 0, "the real RPC child received JSONL RPC requests");
		assert.ok(
			result.rpcRequests.some((request) => request.type === "prompt"),
			"prompt was sent over the RPC transport",
		);
		assert.ok(
			result.rpcResponses.some((response) => response.command === "prompt" && response.success === true),
			"the real RPC child returned a successful prompt response",
		);

		const probePid = Number(result.probeRecords.find((record) => record.event === "registered")?.pid);
		assert.ok(Number.isInteger(probePid) && probePid > 0, "probe extension registered inside the real worker process");
		assert.equal(probePid, result.workerPid, "the loaded probe belongs to the launched worker process");
		assert.ok(
			result.probeRecords.some((record) => record.event === "session_start" && record.pid === probePid),
			"worker reached extension session initialization",
		);
		assert.ok(
			result.probeRecords.some((record) => record.event === "agent_settled" && record.pid === probePid),
			"worker completed its turn through the real RPC transport",
		);

		const stalePath = result.extensionPlan.staleOptional[0];
		assert.ok(
			stalePath && /removed-profile[\\/]extensions[\\/]rtk\.ts$/.test(stalePath),
			`R5 removed optional path identified: ${JSON.stringify(result.extensionPlan)}`,
		);
		assert.ok(
			result.extensionPlan.diagnostics.some((line) => line.includes(stalePath) && /stale/i.test(line)),
			"stale optional entry appears in worker launch diagnostics",
		);
		const extensionArgs = result.args.flatMap((arg, index, all) =>
			arg === "--extension" && all[index + 1] ? [all[index + 1]!] : [],
		);
		assert.equal(extensionArgs.includes(stalePath), false, "removed standalone path is not passed to Pi");
		assert.equal(
			extensionArgs.filter((entry) => /(^|[\\/])rtk\.ts$/.test(entry)).length,
			1,
			"exactly one bundled RTK extension remains",
		);
		assert.equal(extensionArgs.filter((entry) => entry === BUNDLED_RTK_PATH).length, 1);
		assert.equal(result.workerExited, true, "worker process is reaped after settlement");
		assert.equal(result.cleanupComplete, true, "supervisor reported cleanup completion before success");
		assert.deepEqual(result.cleanupIncompleteReasons, []);
		assert.equal(processAlive(result.workerPid), false, "no leaked worker remains after teardown");
	} finally {
		cleanupIfAlive(result.workerPid);
	}
});

test("smoke fails startup when a required fixture dependency is missing and cleans up", async () => {
	const missingProvider = "/tmp/pi-worker-smoke-missing-required-provider.mjs";
	const result = await runWorkerStartupSmoke({
		timeoutMs: 20_000,
		overrideRequiredExtensions: [missingProvider],
	});
	try {
		assert.equal(result.ok, false, "a missing required extension cannot count as success");
		assert.match(result.error ?? "", /exited before settling|Failed to load extension|does not exist|not accessible/i);
		assert.ok(
			result.extensionPlan.missingRequired.includes(missingProvider) ||
				result.extensionPlan.diagnostics.some((line) => line.includes(missingProvider)),
			"missing required extension is identified",
		);
		assert.equal(result.cleanupComplete, true, "failed worker cleanup waited for completion");
		assert.equal(result.workerExited, true, "failed worker is cleaned up");
		assert.equal(processAlive(result.workerPid), false, "no failed worker leaks");
	} finally {
		cleanupIfAlive(result.workerPid);
	}
});

test("smoke times out and cleans up a non-responsive worker", async () => {
	const result = await runWorkerStartupSmoke({
		timeoutMs: 1_500,
		reply: "__HANG__",
	});
	try {
		assert.equal(result.ok, false, "a timed-out worker cannot count as success");
		assert.match(result.error ?? "", /timed out/i);
		assert.ok(result.workerPid, "worker process was spawned before timeout");
		assert.equal(result.cleanupComplete, true, "timed-out worker cleanup waited for completion");
		assert.equal(result.workerExited, true, "timed-out worker is terminated during cleanup");
		assert.equal(processAlive(result.workerPid), false, "timed-out worker does not leak");
	} finally {
		cleanupIfAlive(result.workerPid);
	}
});

test("smoke waits for delayed cleanup of owned descendants before reporting success", async () => {
	const result = await runWorkerStartupSmoke({
		timeoutMs: 60_000,
		spawnDescendant: true,
	});
	try {
		assert.equal(result.ok, true, result.error);
		assert.equal(result.cleanupComplete, true, "cleanup completion signal was observed");
		assert.deepEqual(result.cleanupIncompleteReasons, []);
		assert.ok(
			Number.isInteger(result.descendantPid) && (result.descendantPid ?? 0) > 1,
			"the smoke fixture spawned an owned descendant in the worker process group",
		);
		assert.equal(
			processAlive(result.descendantPid),
			false,
			"owned descendant is gone before the smoke reports success",
		);
		assert.equal(processAlive(result.workerPid), false, "no leaked worker remains");
	} finally {
		cleanupIfAlive(result.descendantPid);
		cleanupIfAlive(result.workerPid);
	}
});
