// Characterization of the tool, command and shortcut boundaries before SUB-13
// moves handlers into thin adapters over runtime operations.
//
// These assertions pin the observable schemas, exposure, result/refusal text
// and durable effects for queued, active, stalled, interrupted and completed
// runs, plus the command/shortcut registration and selection paths.

import assert from "node:assert/strict";
import { test } from "node:test";

import { ORCHESTRATION_EVENTS, type RunSettledPayload } from "../../../orchestrator/events.ts";
import type { RunRecord } from "../../domain/run.ts";
import { waitFor } from "../helpers.ts";
import { withHarness } from "../support/lifecycle-harness.ts";

const SUBAGENT_DESCRIPTION =
	"Start a non-blocking delegated RPC subagent (max 8, parent model by default). Pass task or tasks[] plan (dependsOn, failurePolicy: continue/stop, retryLimit), handoff (standalone|lineage|fork), role (explore|research|oracle|coder|reviewer|security-reviewer). Wait once via subagent_wait.";

function propertyKeys(tool: Record<string, unknown>): string[] {
	const schema = tool.parameters as { properties?: Record<string, unknown> } | undefined;
	return Object.keys(schema?.properties ?? {}).sort();
}

test("tool schemas, exposure, commands and shortcuts stay registered compatibly", async () => {
	await withHarness({ activeTools: ["read", "bash", "edit", "write", "codemode"] }, async (h) => {
		const expected = {
			subagent: ["capabilities", "cwd", "failurePolicy", "handoff", "maxTurns", "model", "provider", "retries", "retryLimit", "role", "skills", "task", "tasks", "thinking", "tools"],
			subagent_wait: ["id", "ids", "includeOutput", "includePane", "plan", "timeoutMs"],
			subagent_status: ["compact", "id", "includeOutput", "includePane", "include_output"],
			subagent_cancel: ["id"],
			subagent_interrupt: ["id"],
			subagent_resume: ["id", "message", "mode"],
			subagent_clean: ["all_sessions", "delete_files", "older_than_hours"],
		} as const;
		for (const [name, keys] of Object.entries(expected)) {
			const tool = h.tools.get(name);
			assert.ok(tool, `${name} must be registered`);
			assert.deepEqual(propertyKeys(tool), keys, `${name} parameter schema changed`);
		}
		const stepSchema = (h.tools.get("subagent")!.parameters as {
			properties: { tasks: { items: { properties: Record<string, unknown> } } };
		}).properties.tasks.items.properties;
		assert.deepEqual(Object.keys(stepSchema).sort(), [
			"capabilities",
			"cwd",
			"dependsOn",
			"handoff",
			"id",
			"maxTurns",
			"model",
			"provider",
			"retries",
			"role",
			"skills",
			"task",
			"thinking",
			"tools",
		]);

		assert.equal(h.tools.get("subagent")!.description, SUBAGENT_DESCRIPTION);
		assert.equal(h.tools.get("subagent")!.promptSnippet, "Start delegated, non-blocking, RPC-supervised Pi subagents (one or a dependency plan)");
		assert.equal(h.toolExposure("subagent"), undefined);
		for (const name of ["subagent_wait", "subagent_status", "subagent_cancel", "subagent_interrupt", "subagent_resume", "subagent_clean"]) {
			assert.equal(h.toolExposure(name), "codemode", `${name} must stay hidden behind codemode`);
		}
		assert.equal(h.tools.get("subagent_wait")!.description, "subagent_wait blocks once for run(s) or a plan to settle (use instead of polling subagent_status). Pass a larger timeoutMs (e.g. 1800000) for long builds or deploys. Returns report-first summary, or state+pane on timeout.");
		assert.equal(h.tools.get("subagent_status")!.description, "Inspect live run/plan state or list all (report-first when settled; non-blocking). Use subagent_wait to wait.");
		assert.equal(h.tools.get("subagent_cancel")!.description, "Cancel an RPC subagent run or plan by id (`continue` cancels dependents; `stop` halts plan).");
		assert.equal(h.tools.get("subagent_interrupt")!.description, "Send an RPC abort to stop the current turn while keeping the child/transcript alive (holds slot until subagent_cancel).");
		assert.equal(h.tools.get("subagent_resume")!.description, 'Continue a finished/cancelled subagent transcript, or deliver a follow-up/steer to a live RPC worker when mode is set. Pass id (run id, not a plan id) and message (follow-up prompt — parameter name is message, not "prompt").');
		assert.equal(h.tools.get("subagent_clean")!.description, "Clean up settled subagent runs and optionally delete run dirs.");

		const inspect = h.commands.get("subagent-inspect");
		assert.ok(inspect, "subagent-inspect command must be registered");
		assert.equal(inspect.description, "Open the live in-process inspector overlay for a subagent run");
		assert.equal(typeof inspect.handler, "function");
		const shortcut = h.shortcuts.get("alt+s");
		assert.ok(shortcut, "alt+s shortcut must be registered");
		assert.equal(shortcut.description, "Open the subagent inspector on the highest-priority run");
		assert.equal(typeof shortcut.handler, "function");
	});
});

test("queued and active tool boundaries preserve status, timeout, cancel and live-child refusals", async () => {
	await withHarness({ maxConcurrent: "1" }, async (h) => {
		const active = (await h.call("subagent", { task: "active tool boundary" })).details as unknown as RunRecord;
		const queuedResult = await h.call("subagent", { task: "queued tool boundary" });
		const queued = queuedResult.details as unknown as RunRecord;
		assert.match(queuedResult.text, new RegExp(`^Subagent ${queued.id} queued \\(1/1 active;`));
		assert.equal(queued.status, "queued");
		await h.waitForChild(active.id);

		const statusQueued = await h.call("subagent_status", { id: queued.id });
		assert.match(statusQueued.text, /queued/);
		assert.match(statusQueued.text, /queued tool boundary/);
		const statusActive = await h.call("subagent_status", { id: active.id });
		assert.match(statusActive.text, /running/);
		assert.match(statusActive.text, /active tool boundary/);

		const waitQueued = await h.call("subagent_wait", { id: queued.id, timeoutMs: 0 });
		assert.equal(waitQueued.details.timedOut, true);
		assert.match(waitQueued.text, /did not settle within 0ms \(status: queued\)/);

		await assert.rejects(() => h.call("subagent_interrupt", { id: queued.id }), /has not started yet/);
		const refusedResume = await h.call("subagent_resume", { id: active.id, message: "second process" });
		assert.match(refusedResume.text, /still has a live child \(running\)/);
		assert.equal(h.spawnedRpc.length, 1, "refused resume spawns no second process");

		const cancelledQueued = await h.call("subagent_cancel", { id: queued.id });
		assert.match(cancelledQueued.text, new RegExp(`Subagent ${queued.id} cancelled\\.`));
		const waitCancelled = await h.call("subagent_wait", { id: queued.id, timeoutMs: 0 });
		assert.equal(waitCancelled.details.timedOut, false);
		assert.match(waitCancelled.text, /cancelled/);

		const cancelledActive = await h.call("subagent_cancel", { id: active.id });
		assert.match(cancelledActive.text, new RegExp(`Subagent ${active.id} cancelled\\.`));
		assert.equal(h.rpcChildren.get(active.id)?.killed, true);
	});
});

test("stalled activity neither settles a run nor wakes the parent, and tool state stays running", async () => {
	await withHarness({ stallSeconds: "1" }, async (h) => {
		const run = (await h.call("subagent", { task: "stalled tool boundary" })).details as unknown as RunRecord;
		await h.waitForChild(run.id);
		// The controlled threshold is 1s; keep the sleep just beyond it.
		await new Promise((resolve) => setTimeout(resolve, 1_300));
		const inspected = await h.call("subagent_status", { id: run.id });
		assert.match(inspected.text, /running/);
		assert.match(inspected.text, /stalled tool boundary/);
		const waited = await h.call("subagent_wait", { id: run.id, timeoutMs: 0 });
		assert.equal(waited.details.timedOut, true);
		assert.match(waited.text, /running/);
		assert.equal(
			h.events.filter((event) => event.channel.endsWith("runSettled")).length,
			0,
			"a stall publishes no settlement",
		);
		assert.equal(h.messages.length, 0, "a stall does not wake the parent");
		await h.call("subagent_cancel", { id: run.id });
	});
});

test("interrupted tool boundary preserves wait result, status, refusal and steering reuse", async () => {
	await withHarness({ maxConcurrent: "1", interruptConfirmMs: "5000" }, async (h) => {
		const run = (await h.call("subagent", { task: "interrupt tool boundary" })).details as unknown as RunRecord;
		const child = await h.waitForChild(run.id);
		child.on("command", (command: Record<string, unknown>) => {
			if (command.type === "abort") child.emitRecord({ type: "agent_settled", aborted: true });
		});

		const waiting = h.call("subagent_wait", { id: run.id, timeoutMs: 10_000 });
		const interrupted = await h.call("subagent_interrupt", { id: run.id });
		assert.match(interrupted.text, new RegExp(`Subagent ${run.id} interrupted\\.`));
		assert.equal((interrupted.details as RunRecord).status, "interrupted");
		const waited = await waiting;
		assert.equal(waited.details.timedOut, false);
		assert.match(waited.text, /interrupted/);

		const status = await h.call("subagent_status", { id: run.id });
		assert.match(status.text, /interrupted/);
		assert.match(status.text, /interrupt: turn aborted/);

		const refused = await h.call("subagent_resume", { id: run.id, message: "second process" });
		assert.match(refused.text, /still has a live child \(interrupted\)/);
		assert.equal(h.spawnedRpc.length, 1);

		const steered = await h.call("subagent_resume", { id: run.id, mode: "steer", message: "continue" });
		assert.match(steered.text, /Sent steer message to live subagent/);
		await waitFor(async () => (await h.readRuns()).find((entry) => entry.id === run.id)?.status === "running");
		assert.equal(h.spawnedRpc.length, 1, "steering reuses the same worker");

		const cancelled = await h.call("subagent_cancel", { id: run.id });
		assert.match(cancelled.text, new RegExp(`Subagent ${run.id} cancelled\\.`));
		const settled = h.events
			.filter((event) => event.channel === ORCHESTRATION_EVENTS.runSettled && (event.data as RunSettledPayload).runId === run.id)
			.map((event) => (event.data as RunSettledPayload).status);
		assert.deepEqual(settled, ["interrupted", "cancelled"]);
	});
});

test("completed tool boundary preserves wait/status output, refusal errors and clean summary", async () => {
	await withHarness(undefined, async (h) => {
		const run = (await h.call("subagent", { task: "completed tool boundary" })).details as unknown as RunRecord;
		await h.waitForChild(run.id);
		const waiting = h.call("subagent_wait", { id: run.id, timeoutMs: 10_000 });
		await h.completeRun(run, { output: "completed boundary result" });
		const waited = await waiting;
		assert.equal(waited.details.timedOut, false);
		assert.match(waited.text, /completed boundary result/);
		const status = await h.call("subagent_status", { id: run.id });
		assert.match(status.text, /completed/);
		assert.match(status.text, /completed boundary result/);
		const listed = await h.call("subagent_status", {});
		assert.ok(listed.text.includes(run.id.slice(0, 8)));

		const alreadyInterrupted = await h.call("subagent_interrupt", { id: run.id });
		assert.match(alreadyInterrupted.text, new RegExp(`Subagent ${run.id} is already completed\\.`));
		const alreadyCancelled = await h.call("subagent_cancel", { id: run.id });
		assert.match(alreadyCancelled.text, new RegExp(`Subagent ${run.id} is already completed\\.`));

		await assert.rejects(() => h.call("subagent_status", { id: "missing-tool-id" }), /Unknown subagent run or plan/);
		await assert.rejects(() => h.call("subagent_wait", { id: "missing-tool-id" }), /Unknown subagent run/);
		await assert.rejects(() => h.call("subagent_wait", { id: run.id, ids: [run.id] }), /either id or ids/);
		await assert.rejects(() => h.call("subagent_wait", { ids: [] }), /needs at least one id/);
		await assert.rejects(() => h.call("subagent_cancel", { id: "missing-tool-id" }), /Unknown subagent run/);
		await assert.rejects(() => h.call("subagent_interrupt", { id: "missing-tool-id" }), /Unknown subagent run/);
		await assert.rejects(() => h.call("subagent_resume", { id: "missing-tool-id", message: "x" }), /Unknown subagent run/);
		await assert.rejects(() => h.call("subagent_resume", { id: run.id, message: "   " }), /must not be empty/);
		await assert.rejects(
			() => h.call("subagent", { task: "one", tasks: [{ task: "two" }] }),
			/Pass either `task`/,
		);

		const cleaned = await h.call("subagent_clean", {});
		assert.match(cleaned.text, /Cleaned 1 settled run\(s\), deleted 0 run dir\(s\), skipped 0\./);
	});
});
