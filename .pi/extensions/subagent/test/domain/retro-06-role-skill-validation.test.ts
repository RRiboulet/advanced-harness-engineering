import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import type { RunRecord } from "../../index.ts";
import { withHarness } from "../support/lifecycle-harness.ts";

async function withBrokenLocalBaseline<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
	const cwd = await mkdtemp(path.join(tmpdir(), "retro06-cwd-"));
	try {
		// A malformed/unrelated local skill must not break reviewer/explore role defaults.
		await mkdir(path.join(cwd, "skills", "tdd"), { recursive: true });
		await writeFile(path.join(cwd, "skills", "tdd", "SKILL.md"), "kept\n", "utf8");
		return await fn(cwd);
	} finally {
		await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
}

test("retro-06: reviewer and explore role defaults work individually and in a plan when unrelated local skills are malformed", async () => {
	await withBrokenLocalBaseline(async (cwd) => {
		await withHarness({ cwd }, async (harness) => {
			const reviewer = (await harness.call("subagent", { task: "review this diff", role: "reviewer" })).details as RunRecord;
			assert.equal(harness.spawnedRpc.length, 1);
			assert.deepEqual(reviewer.eligibleSkills, ["review-change"]);

			const explore = (await harness.call("subagent", { task: "explore the repo", role: "explore" })).details as RunRecord;
			assert.equal(harness.spawnedRpc.length, 2);
			assert.deepEqual(explore.eligibleSkills ?? [], []);

			const planned = await harness.call("subagent", {
				tasks: [{ id: "review", task: "planned review", role: "reviewer" }],
			});
			const planRun = (planned.details.runs as RunRecord[])[0]!;
			assert.equal(harness.spawnedRpc.length, 3);
			assert.deepEqual(planRun.eligibleSkills, ["review-change"]);
		});
	});
});

test("retro-06: malformed explicit skill reference identifies offending input and spawns no worker", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "retro06-explicit-"));
	try {
		const malformed = path.join(cwd, "custom-bad", "SKILL.md");
		await mkdir(path.dirname(malformed), { recursive: true });
		await writeFile(malformed, "---\nname: custom-bad\n---\n", "utf8");
		await withHarness({ cwd }, async (harness) => {
			await assert.rejects(
				() => harness.call("subagent", { task: "review", role: "reviewer", skills: [malformed] }),
				(err: Error) => {
					assert.match(err.message, /custom-bad|SKILL\.md/i, `offending input missing from: ${err.message}`);
					assert.match(err.message, /description/i);
					return true;
				},
			);
			await assert.rejects(
				() => harness.call("subagent", { task: "review", role: "reviewer", skills: ["skills"] }),
				/Skill reference "skills".*skills directory/i,
			);
			await assert.rejects(
				() =>
					harness.call("subagent", {
						tasks: [{ id: "review", task: "planned review", role: "reviewer", skills: [malformed] }],
					}),
				/description/i,
			);
			assert.equal(harness.spawnedRpc.length, 0);
			assert.deepEqual(await harness.readPlans(), []);
		});
	} finally {
		await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("retro-06: nonexistent explicit skill paths are rejected instead of resolving a catalog skill", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "retro06-missing-path-"));
	try {
		const missingAbsolute = path.join(cwd, "missing", "review-change", "SKILL.md");
		await withHarness({ cwd }, async (harness) => {
			await assert.rejects(
				() => harness.call("subagent", { task: "review", role: "reviewer", skills: [missingAbsolute] }),
				(err: Error) => {
					assert.match(err.message, /missing.*review-change.*SKILL\.md/i, `offending path missing from: ${err.message}`);
					assert.match(err.message, /unknown|not.?found|does not exist/i);
					return true;
				},
			);
			await assert.rejects(
				() =>
					harness.call("subagent", {
						tasks: [{ id: "review", task: "planned review", role: "reviewer", skills: ["missing/tdd/SKILL.md"] }],
					}),
				/missing\/tdd\/SKILL\.md/,
			);
			assert.equal(harness.spawnedRpc.length, 0);
			assert.deepEqual(await harness.readPlans(), []);

			// Bare skill IDs still resolve through the catalog; only paths lose the fallback.
			const bare = (await harness.call("subagent", { task: "review", role: "reviewer", skills: ["tdd"] })).details as RunRecord;
			assert.ok((bare.eligibleSkills ?? []).includes("tdd"));
			assert.equal(harness.spawnedRpc.length, 1);
		});
	} finally {
		await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
