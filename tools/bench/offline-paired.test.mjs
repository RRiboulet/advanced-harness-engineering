import assert from "node:assert/strict";
import { test } from "node:test";

import { buildArmEnv, parseArgs } from "./offline-paired.mjs";

test("offline-paired: --candidate is explicit and defaults off", () => {
	assert.equal(parseArgs([]).candidate, false);
	assert.equal(parseArgs(["--candidate"]).candidate, true);
	assert.equal(parseArgs(["--ref", "1a88337", "--runs", "2"]).candidate, false);
});

test("offline-paired: candidate env is isolated to the harness arm, never vanilla or default", () => {
	const base = { homeDir: "/tmp/offline-home", agentDir: "/tmp/offline-agent" };
	const defaultHarness = buildArmEnv({ ...base, arm: "harness", candidate: false });
	assert.equal(defaultHarness.PI_HARNESS_ADAPTIVE, undefined);
	const defaultVanilla = buildArmEnv({ ...base, arm: "vanilla", candidate: false });
	assert.equal(defaultVanilla.PI_HARNESS_ADAPTIVE, undefined);
	const candidateHarness = buildArmEnv({ ...base, arm: "harness", candidate: true });
	assert.equal(candidateHarness.PI_HARNESS_ADAPTIVE, "1");
	const candidateVanilla = buildArmEnv({ ...base, arm: "vanilla", candidate: true });
	assert.equal(candidateVanilla.PI_HARNESS_ADAPTIVE, undefined);
	assert.equal(Object.hasOwn(candidateHarness, "OPENAI_API_KEY"), false);
});
