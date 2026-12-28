// R1 / R5 characterization at the production worker launch boundary.
//
// These cases pin the launch-record and brief artifacts for default,
// restricted and explicitly requested worker permissions before the launch
// authorization derivation is consolidated. They intentionally assert only
// the stable effective contract (not implementation details) so they remain
// valid across the extraction: identity, role/mode, effective tool ceiling,
// capability ceiling, policy version/fingerprint and last-mile redaction.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import { WORKER_LAUNCH_ENV, type WorkerLaunchRecord } from "../../../orchestrator/events.ts";
import type { RunRecord } from "../../index.ts";
import { withHarness, type Harness } from "../support/lifecycle-harness.ts";

const SENTINEL = "WORKER-LAUNCH-CHARACTERIZATION-SECRET";

async function inspectLaunch(
	harness: Harness,
	params: Record<string, unknown>,
): Promise<{
	run: RunRecord;
	launch: WorkerLaunchRecord;
	args: string[];
	briefText: string;
	briefFile: string;
}> {
	const before = harness.spawnedRpc.length;
	const started = await harness.call("subagent", {
		...params,
		task: `${String(params.task)} password: ${SENTINEL}`,
	});
	const run = started.details as RunRecord;
	await harness.waitForChild(run.id);
	assert.equal(harness.spawnedRpc.length, before + 1, "exactly one child was launched");
	const spawned = harness.spawnedRpc.at(-1)!;
	const raw = spawned.options.env[WORKER_LAUNCH_ENV];
	assert.equal(typeof raw, "string", "launch record env is present");
	const launch = JSON.parse(String(raw)) as WorkerLaunchRecord;
	assert.ok(run.workerBrief, "worker brief was recorded on the run");
	const briefFile = await readFile(path.join(run.runDir, "brief.json"), "utf8");
	return {
		run,
		launch,
		args: spawned.options.args,
		briefText: JSON.stringify(run.workerBrief),
		briefFile,
	};
}

test("R5 characterization: default launch record and brief preserve effective permissions and identity", async () => {
	await withHarness({ maxConcurrent: "8" }, async (harness) => {
		const first = await inspectLaunch(harness, { task: "default worker task" });
		const second = await inspectLaunch(harness, { task: "second default worker task" });
		const { run, launch, briefText, briefFile } = first;
		const brief = run.workerBrief!;

		assert.equal(launch.parentSessionId, harness.ctx.sessionManager.getSessionId());
		assert.equal(launch.workerId, run.id);
		assert.equal(launch.runId, run.id);
		assert.equal(launch.taskId, run.id);
		assert.equal(launch.role, "coder");
		assert.equal(launch.mode, "implement");
		assert.equal(launch.modeSource, "none");
		assert.equal(launch.policyVersion, 1);
		assert.equal(launch.livePolicyChannel, true);
		assert.match(launch.policyFingerprint ?? "", /^policy:[0-9a-f]{64}$/u);
		assert.equal(launch.policyFingerprint, second.launch.policyFingerprint, "policy fingerprint depends on the permission tuple, not run identity");

		const expectedTools = [...(run.tools ?? [])];
		assert.ok(expectedTools.length > 0, "default launch resolved a non-empty tool ceiling");
		assert.deepEqual(launch.tools, [...expectedTools].sort());
		assert.deepEqual(brief.grantedTools, expectedTools);
		assert.deepEqual(launch.capabilityCeiling, []);
		assert.deepEqual(brief.capabilityCeiling, []);
		assert.deepEqual(brief.grantedCapabilities, []);
		assert.equal(brief.mode, "implement");
		assert.equal(brief.authorizationCeiling.policyVersion, launch.policyVersion);
		assert.equal(brief.authorizationCeiling.parentSessionId, launch.parentSessionId);
		assert.equal(brief.authorizationCeiling.workerId, launch.workerId);
		assert.equal(brief.authorizationCeiling.runId, launch.runId);
		assert.equal(brief.authorizationCeiling.taskId, launch.taskId);

		for (const artifact of [briefText, briefFile]) {
			assert.equal(artifact.includes(SENTINEL), false, "sensitive task text was redacted from the brief artifact");
		}

		await harness.completeRun(first.run, { output: "default done" });
		await harness.completeRun(second.run, { output: "second done" });
	});
});

test("R5 characterization: restricted and explicitly requested launch permissions are bounded by role and ceiling", async () => {
	await withHarness({ maxConcurrent: "8", activeTools: ["read", "write", "edit", "bash", "grep"] }, async (harness) => {
		const restricted = await inspectLaunch(harness, {
			task: "restricted explore worker",
			role: "explore",
			tools: ["read", "write", "edit", "bash", "grep"],
		});
		assert.equal(restricted.run.role, "explore");
		assert.equal(restricted.launch.role, "explore");
		assert.equal(restricted.launch.mode, "review");
		assert.deepEqual(restricted.run.tools, ["read", "bash", "grep"]);
		assert.deepEqual(restricted.launch.tools, ["bash", "grep", "read"]);
		assert.deepEqual(restricted.run.workerBrief?.grantedTools, ["read", "bash", "grep"]);
		assert.equal(restricted.run.workerBrief?.mode, "review");
		assert.deepEqual(restricted.launch.capabilityCeiling, []);
		assert.deepEqual(restricted.run.workerBrief?.capabilityCeiling, []);
		assert.ok(restricted.launch.integrations.includes("local"));
		assert.equal(restricted.run.workerBrief?.grantedIntegrations.includes("local"), true);

		const explicit = await inspectLaunch(harness, {
			task: "explicit coder worker",
			role: "coder",
			tools: ["read", "bash"],
			capabilities: ["git:push"],
		});
		assert.equal(explicit.launch.role, "coder");
		assert.equal(explicit.launch.mode, "implement");
		assert.deepEqual(explicit.run.tools, ["read", "bash"]);
		assert.deepEqual(explicit.launch.tools, ["bash", "read"]);
		assert.deepEqual(explicit.run.workerBrief?.grantedTools, ["read", "bash"]);
		assert.deepEqual(explicit.launch.capabilityCeiling, ["git:push"]);
		assert.deepEqual(explicit.run.workerBrief?.capabilityCeiling, ["git:push"]);
		assert.deepEqual(explicit.run.workerBrief?.grantedCapabilities, [], "requested capabilities are not a grant");
		assert.ok(explicit.launch.integrations.includes("git"), "capability integration is in the launch scope");
		assert.ok(explicit.launch.integrations.includes("local"), "tool integration is in the launch scope");
		assert.equal(explicit.run.workerBrief?.grantedIntegrations.includes("local"), true);
		assert.equal(explicit.run.workerBrief?.authorizationCeiling.policyVersion, explicit.launch.policyVersion);

		const args = explicit.args;
		const toolsIndex = args.indexOf("--tools");
		assert.ok(toolsIndex >= 0, "child argv carried the resolved tool loadout");
		assert.equal(args[toolsIndex + 1], "read,bash");

		await harness.completeRun(restricted.run, { output: "restricted done" });
		await harness.completeRun(explicit.run, { output: "explicit done" });
	});
});
