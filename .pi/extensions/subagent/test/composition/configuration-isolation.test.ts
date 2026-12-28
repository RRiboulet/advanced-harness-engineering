// Configuration reads, isolated instance construction and pure domain helpers
// (SUB-04 / R3 / R8). These tests pin the boundaries moved out of index.ts:
// environment reads happen at construction time, instances do not share them,
// child markers are consumed at the original times, and pure decisions have no
// runtime or I/O side effects.

import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import { WORKER_LAUNCH_ENV } from "../../../orchestrator/events.ts";

import {
	DEFAULT_MAX_CONCURRENT,
	DEFAULT_STALL_SECONDS,
	DEFAULT_TOOL_STALL_SECONDS,
	GC_DAYS,
	clearChildLaunchEnvironment,
	isChildLaunchEnvironment,
	readBooleanEnv,
	readIntEnv,
	readNonNegativeIntEnv,
	readParentConfiguration,
} from "../../configuration.ts";
import { DEFAULT_STALL_AFTER_MS, DEFAULT_TOOL_STALL_AFTER_MS, statusDetail } from "../../status.ts";
import { applyMaxTurnsMargin, resolveMaxTurns } from "../../turn-budget.ts";
import { sanitizeCapabilities, sanitizeRole, sanitizeSkills, sanitizeTools } from "../../worker-options.ts";
import { createSubagentExtension } from "../../index.ts";
import { createFakeHost } from "../fake-pi.ts";
import { createHarness, SESSION_ID, withHarness } from "../support/lifecycle-harness.ts";
import { waitFor, withEnv, withTempAgentDir } from "../helpers.ts";

test("configuration readers accept an isolated environment and preserve defaults", () => {
	const empty = {};
	const defaults = readParentConfiguration(empty);
	assert.equal(defaults.maxConcurrent, DEFAULT_MAX_CONCURRENT);
	assert.equal(defaults.notifyOnCompletion, true);
	assert.equal(defaults.killOnShutdown, false);
	assert.equal(defaults.gcDays, GC_DAYS);
	assert.equal(defaults.interruptConfirmMs, 3_000);
	assert.equal(defaults.stallAfterMs, DEFAULT_STALL_AFTER_MS);
	assert.equal(defaults.toolStallAfterMs, DEFAULT_TOOL_STALL_AFTER_MS);
	assert.equal(DEFAULT_STALL_SECONDS * 1000, DEFAULT_STALL_AFTER_MS);
	assert.equal(DEFAULT_TOOL_STALL_SECONDS * 1000, DEFAULT_TOOL_STALL_AFTER_MS);

	const custom = readParentConfiguration({
		PI_SUBAGENT_MAX_CONCURRENT: "3",
		PI_SUBAGENT_NOTIFY: "false",
		PI_SUBAGENT_KILL_ON_SHUTDOWN: "1",
		PI_SUBAGENT_GC_DAYS: "0",
		PI_SUBAGENT_INTERRUPT_CONFIRM_MS: "250",
		PI_SUBAGENT_STALL_SECONDS: "4",
		PI_SUBAGENT_TOOL_STALL_SECONDS: "9",
	});
	assert.deepEqual(custom, {
		maxConcurrent: 3,
		notifyOnCompletion: false,
		killOnShutdown: true,
		gcDays: 0,
		interruptConfirmMs: 250,
		stallAfterMs: 4_000,
		toolStallAfterMs: 9_000,
	});

	const env = { PI_TEST_INT: "12", PI_TEST_BOOL: "off", PI_TEST_NEG: "0" };
	assert.equal(readIntEnv("PI_TEST_INT", 7, env), 12);
	assert.equal(readBooleanEnv("PI_TEST_BOOL", true, env), false);
	assert.equal(readNonNegativeIntEnv("PI_TEST_NEG", 7, env), 0);
	assert.equal(process.env.PI_TEST_INT, undefined, "explicit environment reads do not mutate process.env");
});

test("child launch selection preserves legacy markers and clears launch environment in the original order", async () => {
	assert.equal(isChildLaunchEnvironment({ PI_SUBAGENT_CHILD: "1" }), true);
	assert.equal(isChildLaunchEnvironment({ PI_TMUX_SUBAGENT_CHILD: "1" }), true);
	assert.equal(isChildLaunchEnvironment({ PI_SUBAGENT_CHILD: "0" }), false);

	const childEnv = {
		PI_SUBAGENT_CHILD: "1",
		PI_SUBAGENT_RPC: "1",
		PI_SUBAGENT_CAPABILITIES: "git:push",
		PI_ALLOW_CAPABILITIES: "",
		PI_SUBAGENT_MAX_TURNS: "6",
		[WORKER_LAUNCH_ENV]: "raw",
	};
	clearChildLaunchEnvironment(childEnv);
	assert.deepEqual(childEnv, {});

	const launchEnv = {
		PI_SUBAGENT_CHILD: undefined,
		PI_TMUX_SUBAGENT_CHILD: "1",
		PI_SUBAGENT_RPC: "1",
		PI_SUBAGENT_ROLE: "coder",
		PI_ORCHESTRATOR_ROLE: "worker",
		PI_SUBAGENT_CAPABILITIES: "git:push",
		PI_ALLOW_CAPABILITIES: "",
		PI_SUBAGENT_MAX_TURNS: undefined,
	} as Record<string, string | undefined>;
	await withEnv(launchEnv, async () => {
		const host = createFakeHost({ sessionId: "legacy-child-selection" });
		createSubagentExtension()(host.pi);
		assert.equal(host.tools.size, 0, "child path registers no parent tools");
		assert.ok(host.handlers.has("before_agent_start"), "child registers the worker context seam");
		assert.equal(process.env.PI_SUBAGENT_CHILD, undefined, "child marker scrubbed at init");
		assert.equal(process.env.PI_TMUX_SUBAGENT_CHILD, undefined, "legacy child marker scrubbed at init");
		assert.equal(process.env.PI_SUBAGENT_RPC, undefined, "RPC marker scrubbed at init");
		assert.equal(process.env.PI_SUBAGENT_CAPABILITIES, undefined, "legacy capability marker scrubbed at init");
		assert.equal(process.env.PI_SUBAGENT_MAX_TURNS, undefined, "turn budget marker scrubbed at init");
		assert.equal(process.env.PI_SUBAGENT_ROLE, "coder", "role stays latched until session_start");
		assert.equal(process.env.PI_ORCHESTRATOR_ROLE, "worker", "role stays latched until session_start");
		await host.fire("session_start", { reason: "startup" });
		assert.equal(process.env.PI_SUBAGENT_ROLE, undefined, "role scrubbed at session_start");
		assert.equal(process.env.PI_ORCHESTRATOR_ROLE, undefined, "orchestrator role scrubbed at session_start");
	});
});

test("two parent instances constructed in one process keep independent environment configuration", async () => {
	await withTempAgentDir(async (root) => {
		const dirA = path.join(root, "instance-a");
		const dirB = path.join(root, "instance-b");
		await mkdir(dirA);
		await mkdir(dirB);
		const hA = await withEnv({ PI_CODING_AGENT_DIR: dirA }, () =>
			createHarness({ maxConcurrent: "1" }),
		);
		const hB = await withEnv({ PI_CODING_AGENT_DIR: dirB }, () =>
			createHarness({ maxConcurrent: "2" }),
		);
		try {
			await withEnv({ PI_CODING_AGENT_DIR: dirA }, async () => {
				await hA.call("subagent", { task: "a first" });
				await hA.call("subagent", { task: "a second" });
			});
			await withEnv({ PI_CODING_AGENT_DIR: dirB }, async () => {
				await hB.call("subagent", { task: "b first" });
				await hB.call("subagent", { task: "b second" });
			});

			await waitFor(async () => {
				const [a, b] = await Promise.all([hA.readRuns(), hB.readRuns()]);
				return a.length === 2 && b.length === 2;
			});

			const [runsA, runsB] = await Promise.all([hA.readRuns(), hB.readRuns()]);
			assert.equal(runsA.filter((run) => run.status === "running").length, 1);
			assert.equal(runsA.filter((run) => run.status === "queued").length, 1);
			assert.equal(runsB.filter((run) => run.status === "running").length, 2);
			assert.ok(SESSION_ID.length > 0);
		} finally {
			await withEnv({ PI_CODING_AGENT_DIR: dirA }, () => hA.shutdown());
			await withEnv({ PI_CODING_AGENT_DIR: dirB }, () => hB.shutdown());
		}
	});
});

test("a single module import supports isolated child and parent instances in one process", async () => {
	let childHost: ReturnType<typeof createFakeHost> | undefined;
	await withEnv(
		{
			PI_SUBAGENT_CHILD: "1",
			PI_TMUX_SUBAGENT_CHILD: undefined,
			PI_SUBAGENT_ROLE: "coder",
			PI_SUBAGENT_MAX_CONCURRENT: undefined,
		},
		async () => {
			childHost = createFakeHost({ sessionId: "isolated-child-instance" });
			createSubagentExtension()(childHost.pi);
			assert.equal(childHost.tools.size, 0, "child instance registers no parent tools");
			assert.ok(childHost.handlers.has("tool_call"), "child instance registers the enforcement handler");
			assert.equal(process.env.PI_SUBAGENT_CHILD, undefined, "child marker consumed at its own construction");
		},
	);
	await withHarness({ maxConcurrent: "1" }, async (h) => {
		assert.ok(h.tools.has("subagent"), "parent instance registers the launch tool");
		assert.ok(h.tools.has("subagent_status"), "parent instance registers management tools");
		assert.equal(childHost?.tools.size, 0, "the already-constructed child instance stays isolated");
		assert.ok(childHost?.handlers.has("tool_call"), "the child instance keeps its own handlers");
	});
});

test("pure status, turn-budget and worker-option helpers are independently testable", () => {
	assert.equal(
		statusDetail({
			kind: "active",
			elapsedText: "2s",
			activeDurationText: "45s",
			activeScope: "provider",
			toolName: "bash",
			waitingDurationText: null,
			snapshotState: "present",
			snapshotError: null,
			snapshotProblemText: null,
			quietDurationText: null,
			statusLabel: null,
		} as never),
		"active 45s (bash)",
	);
	assert.equal(resolveMaxTurns(undefined, "coder"), applyMaxTurnsMargin(30));
	assert.equal(resolveMaxTurns(12, "reviewer"), applyMaxTurnsMargin(12));
	assert.throws(() => resolveMaxTurns(0, "coder"), /maxTurns must be a safe integer/);

	assert.equal(sanitizeRole("  Coder "), "coder");
	assert.deepEqual(sanitizeTools([" bash ", "", 1 as never]), ["bash"]);
	assert.deepEqual(sanitizeSkills([" tdd ", "tdd", ""]), ["tdd"]);
	assert.deepEqual(sanitizeCapabilities([" git:push ", "git:push"]), ["git:push"]);
	assert.throws(() => sanitizeCapabilities(["not:a:capability"]), /Unknown capability/);
});
