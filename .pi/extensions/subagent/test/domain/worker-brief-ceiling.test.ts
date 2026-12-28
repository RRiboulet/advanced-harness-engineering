// Regression coverage for review finding 8: reviewer and security-reviewer
// production briefs must advertise the read-only ceiling that the child
// bootstrap and tool cap actually enforce.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { RunRecord } from "../../index.ts";
import { withHarness } from "../support/lifecycle-harness.ts";

test("reviewer and security-reviewer production briefs advertise the enforced read-only ceiling", async () => {
	await withHarness({ maxConcurrent: "8" }, async (harness) => {
		for (const role of ["reviewer", "security-reviewer"] as const) {
			const result = await harness.call("subagent", {
				task: `Review the fixture for ${role}`,
				role,
			});
			const run = result.details as RunRecord;
			assert.ok(run.workerBrief, `${role} run recorded a worker brief`);
			assert.equal(
				run.workerBrief.roleOperationCeiling,
				"read-only",
				`${role} brief ceiling disagreed with the enforced read-only tool role`,
			);
		}
	});
});
