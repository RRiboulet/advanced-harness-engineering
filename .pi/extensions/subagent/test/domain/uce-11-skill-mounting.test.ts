import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import { loadSkills } from "@earendil-works/pi-coding-agent";

import type { RunRecord } from "../../index.ts";
import { waitFor, withTempAgentDir } from "../helpers.ts";
import { withHarness, type Harness } from "../support/lifecycle-harness.ts";

function skillPaths(args: string[]): string[] {
	return args.flatMap((arg, index) => (arg === "--skill" && args[index + 1] ? [args[index + 1]!] : []));
}

function assertInstalledSdkLoads(run: RunRecord, args: string[], expected: string[]): void {
	const paths = skillPaths(args);
	assert.equal(paths.length > 0, true, "the production launch mounted no skills");
	const loaded = loadSkills({
		cwd: run.cwd,
		agentDir: process.env.PI_CODING_AGENT_DIR,
		skillPaths: paths,
		includeDefaults: false,
	});
	assert.deepEqual(loaded.skills.map((skill) => skill.name).sort(), [...expected].sort());
	assert.deepEqual(loaded.diagnostics, [], "the installed SDK rejected a production skill path");
	assert.deepEqual(run.workerBrief?.eligibleSkills, [...expected].sort());
}

async function spawnedFor(harness: Harness, runId: string): Promise<string[]> {
	if (!harness.spawnedRpc.some((candidate) => candidate.runId === runId)) {
		await waitFor(() => harness.spawnedRpc.some((candidate) => candidate.runId === runId));
	}
	const spawned = harness.spawnedRpc.find((candidate) => candidate.runId === runId);
	assert.ok(spawned, `no production spawn recorded for ${runId}`);
	return spawned.options.args;
}

test("UCE-11 finding 6: default-catalog bare names mount as exact files in the installed SDK", async () => {
	await withHarness({}, async (harness) => {
		const run = (await harness.call("subagent", {
			task: "review with a named eligible skill",
			role: "reviewer",
			skills: ["tdd"],
		})).details as RunRecord;
		const args = await spawnedFor(harness, run.id);
		assert.equal(skillPaths(args).every((skillPath) => path.isAbsolute(skillPath)), true);
		assertInstalledSdkLoads(run, args, ["review-change", "tdd"]);
	});
});

test("UCE-11 finding 6: plan launches mount default-catalog bare names in the installed SDK", async () => {
	await withHarness({}, async (harness) => {
		const planned = await harness.call("subagent", {
			tasks: [{ id: "review", task: "planned review", role: "reviewer", skills: ["tdd"] }],
		});
		const run = (planned.details.runs as RunRecord[])[0]!;
		assertInstalledSdkLoads(run, await spawnedFor(harness, run.id), ["review-change", "tdd"]);
	});
});

test("UCE-11 finding 6: SDK name mismatches are rejected before spawn", async () => {
	await withTempAgentDir(async (dir) => {
		const alias = path.join(dir, "alias", "SKILL.md");
		await mkdir(path.dirname(alias), { recursive: true });
		await writeFile(alias, "---\nname: actual-name\ndescription: fixture\n---\n", "utf8");
		await withHarness({}, async (harness) => {
			await assert.rejects(
				() => harness.call("subagent", { task: "name mismatch", role: "reviewer", skills: [alias] }),
				/different skill name/i,
			);
			assert.equal(harness.spawnedRpc.length, 0);
		});
	});
});

test("UCE-11 finding 6: SDK name collisions are rejected before spawn", async () => {
	await withTempAgentDir(async (dir) => {
		const paths = [path.join(dir, "first", "SKILL.md"), path.join(dir, "second", "SKILL.md")];
		for (const skillPath of paths) {
			await mkdir(path.dirname(skillPath), { recursive: true });
			await writeFile(skillPath, "---\nname: shared-name\ndescription: fixture\n---\n", "utf8");
		}
		await withHarness({}, async (harness) => {
			await assert.rejects(
				() => harness.call("subagent", { task: "name collision", role: "reviewer", skills: paths }),
				/collision/i,
			);
			assert.equal(harness.spawnedRpc.length, 0);
		});
	});
});

test("UCE-11 finding 6: resume preserves SDK-loadable exact skill paths", async () => {
	await withHarness({}, async (harness) => {
		const initial = (await harness.call("subagent", {
			task: "initial review",
			role: "reviewer",
			skills: ["tdd"],
		})).details as RunRecord;
		const sessionFile = path.join(initial.runDir, "session", "standalone.jsonl");
		await writeFile(
			sessionFile,
			`${JSON.stringify({ type: "session", version: 3, id: initial.id, timestamp: new Date().toISOString(), cwd: initial.cwd })}\n`,
			"utf8",
		);
		initial.sessionFile = sessionFile;
		await harness.completeRun(initial);

		const resumed = (await harness.call("subagent_resume", {
			id: initial.id,
			message: "continue the review",
		})).details as RunRecord;
		assertInstalledSdkLoads(resumed, await spawnedFor(harness, resumed.id), ["review-change", "tdd"]);
	});
});
