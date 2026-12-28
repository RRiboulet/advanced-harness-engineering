import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import {
	__test__,
	createSubagentExtension,
	type ChildResult,
	type RunRecord,
	type SubagentTestHooks,
} from "../../index.ts";
import { ORCHESTRATION_EVENTS } from "../../../orchestrator/events.ts";
import { REPORT_FILE_NAME } from "../../report.ts";
import { createFakeHost } from "../fake-pi.ts";
import { withEnv, withTempAgentDir } from "../helpers.ts";
import { SESSION_ID, createHarness, withHarness } from "../support/lifecycle-harness.ts";

function makeRun(runDir: string, overrides: Partial<RunRecord> = {}): RunRecord {
	const id = overrides.id ?? "run-finalize-1";
	return {
		id,
		task: "Inspect auth module and report findings",
		cwd: process.cwd(),
		provider: "example",
		model: "test-model",
		thinking: "medium",
		tmuxSession: `subagent-${id}`,
		tmuxTarget: `subagent-${id}:0.0`,
		attachCommand: `pi --subagent-attach ${id}`,
		runDir,
		resultPath: path.join(runDir, "result.json"),
		trusted: true,
		status: "running",
		deliveryState: "unconsumed",
		createdAt: Date.now() - 1_000,
		startedAt: Date.now() - 900,
		...overrides,
	};
}

async function setupDirectExtension(agentDir: string) {
	let hooks: SubagentTestHooks | undefined;
	const host = createFakeHost();
	const pi = {
		...host.pi,
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
	};
	const ext = createSubagentExtension({
		onTestHooks: (h) => {
			hooks = h;
		},
	});
	ext(pi as never);
	assert.ok(hooks, "onTestHooks should provide finalizeRun and notifyCompletion");

	const ctx = {
		cwd: process.cwd(),
		hasUI: false,
		mode: "text",
		isProjectTrusted: () => true,
		getContextUsage: () => undefined,
		model: { provider: "example", id: "parent-model" },
		modelRegistry: {
			find: () => undefined,
			getAll: () => [{ provider: "example", id: "parent-model" }],
		},
		sessionManager: {
			getSessionId: () => SESSION_ID,
			getSessionFile: () => path.join(agentDir, "sessions", `${SESSION_ID}.jsonl`),
			getEntries: () => [],
			getBranch: () => [],
		},
		ui: {
			notify: () => undefined,
			setWidget: () => undefined,
			setFooter: () => undefined,
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
	};
	await hooks.ensureSessionPaths(ctx as never);
	return { host, hooks, ctx };
}

test("notifyCompletion: source === 'review-command' uses pi.appendEntry with zero triggerTurn: true calls", async () => {
	await withTempAgentDir(async (agentDir) => {
		await withEnv({ PI_SUBAGENT_NOTIFY_ON_COMPLETION: undefined }, async () => {
			const { host, hooks } = await setupDirectExtension(agentDir);
			const runDir = path.join(agentDir, "run-review");
			await mkdir(runDir, { recursive: true });

			const run = makeRun(runDir, {
				id: "review-run-1",
				status: "completed",
				source: "review-command",
				report: {
					artifactPath: path.join(runDir, REPORT_FILE_NAME),
					artifactBytes: 128,
					head: "Review complete",
					truncated: false,
					status: "ok",
					summary: "No blocking issues found in diff.",
				},
			});
			hooks.runs.set(run.id, run);

			await hooks.notifyCompletion(run);

			assert.equal(
				host.messages.filter((m) => m.options?.triggerTurn === true).length,
				0,
				"review-command must never trigger an LLM turn",
			);
			assert.equal(host.messages.length, 0, "review-command must not send a custom message");
			assert.equal(host.appended.length, 1, "review-command must append a UI-only entry");
			assert.equal(host.appended[0]?.customType, "subagent-review-result");
			const data = host.appended[0]?.data as Record<string, unknown>;
			assert.equal(data.id, "review-run-1");
			assert.equal(data.reportStatus, "ok");
			assert.equal(data.summary, "No blocking issues found in diff.");
			assert.equal(data.reportPath, path.join(runDir, REPORT_FILE_NAME));
		});
	});
});

test("subagentDispatch propagates source: 'review-command' to RunRecord and settles via appendEntry", async () => {
	await withHarness(undefined, async (h) => {
		const appended: Array<{ customType: string; data: unknown }> = [];
		(h.pi as Record<string, unknown>).appendEntry = (customType: string, data: unknown) => {
			appended.push({ customType, data });
		};

		let dispatchedRunId: string | undefined;
		h.pi.events.emit(ORCHESTRATION_EVENTS.subagentDispatch, {
			task: "Review uncommitted changes",
			role: "reviewer",
			source: "review-command",
			onDispatched: (res: { ok: boolean; runId?: string }) => {
				if (res.ok) dispatchedRunId = res.runId;
			},
		});

		// Wait for async launchSingleRun
		for (let i = 0; i < 40 && !dispatchedRunId; i++) {
			await new Promise((r) => setTimeout(r, 20));
		}
		assert.ok(dispatchedRunId, "dispatch should produce a runId");

		const runs = await h.readRuns();
		const run = runs.find((r) => r.id === dispatchedRunId);
		assert.ok(run, "run should be persisted");
		assert.equal(run.source, "review-command");

		await h.completeRun(run, {
			output: 'LGTM\n\n```subagent-report\n{"version":1,"status":"ok","summary":"Clean diff."}\n```',
		});

		for (let i = 0; i < 40 && appended.length === 0; i++) {
			await new Promise((r) => setTimeout(r, 20));
		}
		assert.equal(h.messages.length, 0, "review-command must not call sendMessage");
		assert.equal(appended.length, 1);
		assert.equal(appended[0]?.customType, "subagent-review-result");
	});
});

test("notifyCompletion: background subagent completion uses deliverAs: 'nextTurn' and triggerTurn: false", async () => {
	await withTempAgentDir(async (agentDir) => {
		await withEnv({ PI_SUBAGENT_NOTIFY_ON_COMPLETION: undefined }, async () => {
			const { host, hooks } = await setupDirectExtension(agentDir);
			const runDir = path.join(agentDir, "run-bg");
			await mkdir(runDir, { recursive: true });

			const run = makeRun(runDir, {
				id: "bg-run-1",
				status: "completed",
				report: {
					artifactPath: path.join(runDir, REPORT_FILE_NAME),
					artifactBytes: 256,
					head: "Done",
					truncated: false,
					status: "ok",
					summary: "Refactored parser and verified tests.",
				},
			});
			hooks.runs.set(run.id, run);

			await hooks.notifyCompletion(run);

			assert.equal(host.messages.length, 1);
			assert.deepEqual(host.messages[0]?.options, { deliverAs: "nextTurn", triggerTurn: false });
			assert.equal(
				host.messages.filter((m) => m.options?.triggerTurn === true).length,
				0,
				"zero triggerTurn: true calls",
			);
			const content = String(host.messages[0]?.message.content);
			assert.match(content, /Report: ok — Refactored parser and verified tests\./);
			assert.ok(content.includes(path.join(runDir, REPORT_FILE_NAME)));
		});
	});
});

test("finalizeRun: default parent-facing completion payload returns compact subagent-report summary + report path (not 50 KB raw text)", async () => {
	await withTempAgentDir(async (agentDir) => {
		await withEnv({ PI_SUBAGENT_NOTIFY_ON_COMPLETION: undefined }, async () => {
			const { host, hooks } = await setupDirectExtension(agentDir);
			const runDir = path.join(agentDir, "run-large");
			await mkdir(runDir, { recursive: true });

			const rawChunk = "RAW-CHILD-LINE-THAT-MUST-NOT-BLOAT-PARENT-HISTORY\n".repeat(1_200);
			const fullOutput = `${rawChunk}\n\`\`\`subagent-report\n${JSON.stringify({
				version: 1,
				status: "ok",
				summary: "Completed large analysis with 3 findings.",
				files: ["src/auth.ts"],
				commands: ["node --test"],
				unresolved: [],
			})}\n\`\`\``;
			assert.ok(Buffer.byteLength(fullOutput, "utf8") > 50_000, "fixture should exceed 50 KB");

			const run = makeRun(runDir, { id: "large-run-1" });
			hooks.runs.set(run.id, run);

			const result: ChildResult = {
				status: "completed",
				output: fullOutput,
				finishedAt: Date.now(),
			};
			await hooks.finalizeRun(run, result);

			// Full report preserved on disk at reportPath
			const reportPath = run.report?.artifactPath ?? "";
			assert.equal(reportPath, path.join(runDir, REPORT_FILE_NAME));
			const onDisk = await readFile(reportPath, "utf8");
			assert.equal(onDisk, fullOutput.trim());

			// Parent-facing completion notification is compact and includes summary + path
			assert.equal(host.messages.length, 1);
			assert.deepEqual(host.messages[0]?.options, { deliverAs: "nextTurn", triggerTurn: false });
			const notifyText = String(host.messages[0]?.message.content);
			assert.ok(Buffer.byteLength(notifyText, "utf8") < 1024, "notification should be compact (<1 KB)");
			assert.ok(!notifyText.includes("RAW-CHILD-LINE-THAT-MUST-NOT-BLOAT-PARENT-HISTORY"));
			assert.match(notifyText, /Completed large analysis with 3 findings\./);
			assert.ok(notifyText.includes(reportPath));

			// Default parent-facing runSummary() is also compact and includes summary + path
			const summaryText = __test__.runSummary(run);
			assert.ok(Buffer.byteLength(summaryText, "utf8") < 1500, "default runSummary should be compact");
			assert.ok(!summaryText.includes("RAW-CHILD-LINE-THAT-MUST-NOT-BLOAT-PARENT-HISTORY"));
			assert.match(summaryText, /reported: ok — Completed large analysis with 3 findings\./);
			assert.ok(summaryText.includes(reportPath));
		});
	});
});

test("multi-step plan DAG advances cleanly without triggerTurn: true", async () => {
	await withHarness({ maxConcurrent: "2" }, async (h) => {
		const res = await h.call("subagent", {
			tasks: [
				{ id: "step-a", task: "First step" },
				{ id: "step-b", task: "Second step", dependsOn: ["step-a"] },
			],
		});
		const details = res.details as { plan: { id: string; steps: Array<{ id: string; runIds: string[] }> } };
		const stepARunId = details.plan.steps[0]?.runIds[0];
		assert.ok(stepARunId, "step-a should be launched immediately");

		const runsAfterLaunch = await h.readRuns();
		const stepARun = runsAfterLaunch.find((r) => r.id === stepARunId)!;
		await h.completeRun(stepARun, {
			output: 'Step A done\n\n```subagent-report\n{"version":1,"status":"ok","summary":"Step A complete."}\n```',
		});

		// Wait for step-b to be launched by advancePlanForRun + drainQueue
		let stepBRun: RunRecord | undefined;
		for (let i = 0; i < 60; i++) {
			const currentRuns = await h.readRuns();
			stepBRun = currentRuns.find((r) => r.stepId === "step-b");
			if (stepBRun) break;
			await new Promise((r) => setTimeout(r, 25));
		}
		assert.ok(stepBRun, "step-b should advance and launch automatically without triggerTurn: true");

		await h.completeRun(stepBRun, {
			output: 'Step B done\n\n```subagent-report\n{"version":1,"status":"ok","summary":"Step B complete."}\n```',
		});

		const waited = await h.call("subagent_wait", { plan: details.plan.id, timeoutMs: 5000 });
		assert.match(waited.text, /Plan .* finished: completed\./);
		assert.equal(
			h.messages.filter((m) => m.options?.triggerTurn === true).length,
			0,
			"plan DAG must advance and settle with zero triggerTurn: true calls",
		);
	});
});

test("finalizeRun: records child usage via public pi.appendUsage", async () => {
	await withTempAgentDir(async (agentDir) => {
		const { host, hooks } = await setupDirectExtension(agentDir);
		const runDir = path.join(agentDir, "run-usage-1");
		await mkdir(runDir, { recursive: true });
		const sessionFile = path.join(runDir, "child.jsonl");
		await writeFile(
			sessionFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "child-1", timestamp: new Date().toISOString(), cwd: process.cwd() }),
				JSON.stringify({
					type: "message",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "done" }],
						usage: {
							input: 1200,
							output: 340,
							cacheRead: 800,
							cacheWrite: 100,
							totalTokens: 2440,
							cost: { total: 0.0125 },
						},
					},
				}),
			].join("\n") + "\n",
			"utf8",
		);

		const run = makeRun(runDir, {
			id: "run-usage-1",
			role: "explore",
			sessionFile,
		});
		hooks.runs.set(run.id, run);

		const result: ChildResult = {
			id: run.id,
			status: "completed",
			output: "Done.",
			finishedAt: Date.now(),
			sessionFile,
			provider: "example",
			model: "test-model",
			thinking: "medium",
		};
		await hooks.finalizeRun(run, result);

		assert.equal(host.usageEntries.length, 1);
		assert.equal(host.usageEntries[0]?.kind, "subagent");
		assert.equal(host.usageEntries[0]?.provider, "example");
		assert.equal(host.usageEntries[0]?.model, "test-model");
		assert.equal(host.usageEntries[0]?.note, "explore (run-usage-1)");
		assert.deepEqual(host.usageEntries[0]?.usage, {
			input: 1200,
			output: 340,
			cacheRead: 800,
			cacheWrite: 100,
			totalTokens: 2440,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0125 },
		});
	});
});

test("finalizeRun: incomplete usage stays visible but never enters numeric-only pi.appendUsage as zero", async () => {
	await withTempAgentDir(async (agentDir) => {
		const { host, hooks } = await setupDirectExtension(agentDir);
		const runDir = path.join(agentDir, "run-usage-incomplete");
		await mkdir(runDir, { recursive: true });
		const sessionFile = path.join(runDir, "child.jsonl");
		await writeFile(
			sessionFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "child-incomplete" }),
				JSON.stringify({
					type: "message",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "done" }],
						usage: { input: 50, output: 10, cacheRead: 5, totalTokens: 65, cost: { total: 0.001 } },
					},
				}),
			].join("\n") + "\n",
			"utf8",
		);
		const run = makeRun(runDir, { id: "run-usage-incomplete", sessionFile });
		hooks.runs.set(run.id, run);
		await hooks.finalizeRun(run, {
			version: 1,
			status: "completed",
			output: "Done.",
			finishedAt: Date.now(),
			sessionFile,
		});

		assert.equal(host.usageEntries.length, 0, "null cacheWrite must not be coerced into Pi's numeric buckets");
		assert.equal(run.usage?.input, 50);
		assert.equal(run.usage?.output, 10);
		assert.equal(run.usage?.cacheWrite, null);
		assert.equal(run.usage?.cost, 0.001, "known cost is independent of the unknown cache bucket");
		assert.equal(run.usage?.cacheHitRate, null);
		const summary = __test__.runSummary(run);
		assert.match(summary, /Wunknown/);
		assert.match(summary, /CHunknown/);
		assert.match(summary, /cost \$0\.001000/);
		assert.doesNotMatch(summary, /W0|CH0\.0%|\$0\.000000/);
	});
});

test("finalizeRun: skips pi.appendUsage gracefully when absent on minimal test stub", async () => {
	await withTempAgentDir(async (agentDir) => {
		let hooks: SubagentTestHooks | undefined;
		const host = createFakeHost();
		const minimalPi: Record<string, unknown> = {
			...host.pi,
			registerMessageRenderer: () => undefined,
			registerEntryRenderer: () => undefined,
		};
		delete minimalPi.appendUsage;

		const ext = createSubagentExtension({
			onTestHooks: (h) => {
				hooks = h;
			},
		});
		ext(minimalPi as never);
		assert.ok(hooks);
		await hooks.ensureSessionPaths(host.ctx as never);

		const runDir = path.join(agentDir, "run-usage-minimal");
		await mkdir(runDir, { recursive: true });
		const sessionFile = path.join(runDir, "child.jsonl");
		await writeFile(
			sessionFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "child-2", timestamp: new Date().toISOString(), cwd: process.cwd() }),
				JSON.stringify({
					type: "message",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "done" }],
						usage: { input: 50, output: 10, totalTokens: 60, cost: { total: 0.001 } },
					},
				}),
			].join("\n") + "\n",
			"utf8",
		);

		const run = makeRun(runDir, { id: "run-usage-minimal", sessionFile });
		hooks.runs.set(run.id, run);

		await hooks.finalizeRun(run, {
			id: run.id,
			status: "completed",
			output: "Done.",
			finishedAt: Date.now(),
			sessionFile,
		});
		assert.equal(run.status, "completed");
		assert.equal(host.usageEntries.length, 0);
	});
});
