// Unit and lifecycle harness tests for unified main-chat tool cards (ticket 03).

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { Theme } from "@earendil-works/pi-coding-agent";

import {
	renderLifecycleCall,
	renderLifecycleCallLines,
	renderLifecycleResult,
	renderLifecycleResultLines,
	type LifecycleToolName,
} from "../../cards.ts";
import type { RunRecord } from "../../index.ts";
import type { PlanRecord } from "../../plan.ts";
import { SPINNER_FRAMES } from "../../tui-format.ts";
import { withHarness } from "../support/lifecycle-harness.ts";

const tagTheme = {
	fg: (color: string, text: string) => `[${color}:${text}]`,
	bold: (text: string) => `*${text}*`,
} as unknown as Theme;

const plainTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
	return {
		id: "947a1234-0000-4000-8000-000000000000",
		task: "investigate the flaky subagent test\nwith extra details",
		cwd: "/tmp/project",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		thinking: "medium",
		tmuxSession: "pi-sub-947a1234",
		tmuxTarget: "pi-sub-947a1234:0.0",
		attachCommand: "pi --attach-subagent 947a1234-0000-4000-8000-000000000000",
		runDir: "/tmp/runs/947a1234",
		resultPath: "/tmp/runs/947a1234/result.json",
		trusted: true,
		status: "completed",
		createdAt: 1_000,
		startedAt: 2_000,
		finishedAt: 17_000,
		sessionFile: "/tmp/runs/947a1234/session/child.jsonl",
		role: "explore",
		usage: {
			input: 900,
			output: 300,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1_200,
			cost: 0.0042,
			turns: 3,
		},
		report: {
			artifactPath: "/tmp/runs/947a1234/report.md",
			artifactBytes: 256,
			truncated: false,
			status: "ok",
			summary: "Found root cause in timer cleanup",
		},
		pane: "pane line 1\x1b[2J\npane line 2",
		output: "raw output line 1\n\x1b[32mraw output line 2\x1b[0m",
		...overrides,
	};
}

function makePlan(overrides: Partial<PlanRecord> = {}): PlanRecord {
	return {
		id: "plan-1234-5678",
		createdAt: 1_000,
		policy: "continue",
		status: "running",
		steps: [
			{
				id: "step-a",
				task: "first step",
				cwd: "/tmp/project",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				thinking: "medium",
				handoff: "standalone",
				trusted: true,
				maxTurns: 10,
				dependsOn: [],
				retries: 0,
				attempts: 1,
				runIds: ["947a1234-0000-4000-8000-000000000000"],
				status: "completed",
			},
			{
				id: "step-b",
				task: "second step",
				cwd: "/tmp/project",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				thinking: "medium",
				handoff: "standalone",
				trusted: true,
				maxTurns: 10,
				dependsOn: ["step-a"],
				retries: 0,
				attempts: 1,
				runIds: [],
				status: "pending",
			},
		],
		...overrides,
	};
}

describe("renderLifecycleCallLines", () => {
	test("renders concise previews for all six lifecycle tools", () => {
		const single = renderLifecycleCallLines(
			"subagent",
			{ role: "coder", task: "Fix bug\nsecond line", provider: "anthropic", model: "sonnet" },
			plainTheme,
		);
		assert.match(single[0], /^subagent coder Fix bug$/);
		assert.match(single[1], /anthropic · sonnet/);

		const plan = renderLifecycleCallLines(
			"subagent",
			{ tasks: [{ id: "a", task: "1" }, { id: "b", task: "2", dependsOn: ["a"] }], failurePolicy: "stop" },
			plainTheme,
		);
		assert.equal(plan[0], "subagent plan 2 step(s) · 2 wave(s) · 1 dependency edge(s) · stop");
		assert.ok(plan.some((l) => l.includes("Wave 1")));
		assert.ok(plan.some((l) => l.includes("└─ a  1")));
		assert.ok(plan.some((l) => l.includes("Wave 2")));
		assert.ok(plan.some((l) => l.includes("└─ b ← a  2")));

		const waitSingle = renderLifecycleCallLines("subagent_wait", { id: "947a1234", timeoutMs: 30_000 }, plainTheme);
		assert.equal(waitSingle[0], "subagent_wait #947a · timeout 30s");

		const waitMany = renderLifecycleCallLines("subagent_wait", { ids: ["1111aaaa", "2222bbbb"] }, plainTheme);
		assert.equal(waitMany[0], "subagent_wait #1111, #2222");

		const waitPlan = renderLifecycleCallLines("subagent_wait", { plan: "abcd9999" }, plainTheme);
		assert.equal(waitPlan[0], "subagent_wait plan #abcd");

		const statusAll = renderLifecycleCallLines("subagent_status", { compact: true }, plainTheme);
		assert.equal(statusAll[0], "subagent_status all runs · compact");

		const statusOne = renderLifecycleCallLines("subagent_status", { id: "947a1234", includeOutput: true }, plainTheme);
		assert.equal(statusOne[0], "subagent_status #947a · output");

		const resume = renderLifecycleCallLines(
			"subagent_resume",
			{ id: "947a1234", mode: "steer", message: "Please also check tests" },
			plainTheme,
		);
		assert.equal(resume[0], "subagent_resume #947a (steer) Please also check tests");

		const cancel = renderLifecycleCallLines("subagent_cancel", { id: "947a1234" }, plainTheme);
		assert.equal(cancel[0], "subagent_cancel #947a");

		const interrupt = renderLifecycleCallLines("subagent_interrupt", { id: "947a1234" }, plainTheme);
		assert.equal(interrupt[0], "subagent_interrupt #947a");
	});
});

describe("renderLifecycleResultLines", () => {
	test("collapsed card shows glyph, <role>#<4char>, metrics, and summary while hiding plumbing and raw output", () => {
		const run = makeRun();
		const lines = renderLifecycleResultLines({ details: run }, { expanded: false }, tagTheme);
		const joined = lines.join("\n");

		assert.equal(lines.length, 1);
		assert.ok(joined.includes("[success:✓]"));
		assert.ok(joined.includes("[accent:*explore#947a*]"));
		assert.ok(joined.includes("[muted:15s · 1.2k tok · 3 turns · $0.004200]"));
		assert.ok(joined.includes("Found root cause in timer cleanup"));

		// Plumbing and raw output must not appear when collapsed.
		assert.ok(!joined.includes("tmux:"));
		assert.ok(!joined.includes("attach:"));
		assert.ok(!joined.includes("child session:"));
		assert.ok(!joined.includes("report:"));
		assert.ok(!joined.includes("pi-sub-947a1234"));
		assert.ok(!joined.includes("pane line 1"));
		assert.ok(!joined.includes("raw output line 1"));
	});

	test("extended card metrics preserve complete cache buckets and independent unknowns", () => {
		const complete = makeRun({
			usage: {
				input: 10,
				output: 5,
				cacheRead: 6,
				cacheWrite: 4,
				totalTokens: 25,
				cost: 0.1,
				turns: 1,
				promptTokens: 20,
				cacheHitRate: 0.3,
				incomplete: false,
				warnings: [],
			},
		});
		const completeText = renderLifecycleResultLines({ details: complete }, { expanded: false }, plainTheme).join("\n");
		assert.match(completeText, /input 10/);
		assert.match(completeText, /output 5/);
		assert.match(completeText, /R6/);
		assert.match(completeText, /W4/);
		assert.match(completeText, /prompt 20/);
		assert.match(completeText, /CH30\.0%/);
		assert.match(completeText, /cost \$0\.100000/);

		const partial = makeRun({
			usage: {
				input: 10,
				output: null,
				cacheRead: null,
				cacheWrite: 0,
				totalTokens: 10,
				cost: 0.02,
				turns: 1,
				promptTokens: null,
				cacheHitRate: null,
				incomplete: true,
				warnings: ["provider usage: missing fields"],
			},
		});
		const partialText = renderLifecycleResultLines({ details: partial }, { expanded: false }, plainTheme).join("\n");
		assert.match(partialText, /output unknown/);
		assert.match(partialText, /Runknown/);
		assert.match(partialText, /W0/);
		assert.match(partialText, /CHunknown/);
		assert.match(partialText, /cost \$0\.020000/, "known cost survives unknown output/cache fields");
		assert.match(partialText, /incomplete/);
		assert.doesNotMatch(partialText, /output 0|\$0\.000000/);
	});

	test("collapsed active run uses animated Braille spinner and agent#<4char> fallback", () => {
		const run = makeRun({
			id: "b31cffff",
			role: undefined,
			status: "running",
			finishedAt: undefined,
			report: undefined,
			usage: undefined,
			activity: {
				sequence: 2,
				updatedAt: 5_000,
				phase: "active",
				turns: 1,
			},
		});
		const lines = renderLifecycleResultLines({ details: run }, { expanded: false, spinnerTick: 3, now: 8_000 }, tagTheme);
		assert.ok(lines[0].includes(`[accent:${SPINNER_FRAMES[3]}]`));
		assert.ok(lines[0].includes("[accent:*agent#b31c*]"));
		assert.ok(lines[0].includes("[muted:6s · 1 turn]"));
		assert.ok(lines[0].includes("investigate the flaky subagent test"));
	});

	test("collapsed failed, stalled, and cancelled cards display up to 3 lines of error in error color", () => {
		const failedRun = makeRun({
			status: "failed",
			report: undefined,
			error: "Error line 1\nError line 2\nError line 3\nError line 4 should be clipped",
		});
		const failedLines = renderLifecycleResultLines({ details: failedRun }, { expanded: false }, tagTheme);
		assert.equal(failedLines.length, 4);
		assert.ok(failedLines[0].includes("[error:✗]"));
		assert.equal(failedLines[1], "  [error:Error line 1]");
		assert.equal(failedLines[2], "  [error:Error line 2]");
		assert.equal(failedLines[3], "  [error:Error line 3]");
		assert.ok(!failedLines.join("\n").includes("Error line 4"));

		const stalledRun = makeRun({
			status: "running",
			finishedAt: undefined,
			report: undefined,
			error: undefined,
		}) as RunRecord & { statusKind?: string };
		stalledRun.statusKind = "stalled";
		const stalledLines = renderLifecycleResultLines({ details: stalledRun }, { expanded: false, now: 12_000 }, tagTheme);
		assert.ok(stalledLines[0].includes("[error:⏳]"));
		assert.ok(stalledLines[1].includes("[error:Run stalled"));

		const cancelledRun = makeRun({
			status: "cancelled",
			report: undefined,
			error: "Cancelled by user",
		});
		const cancelledLines = renderLifecycleResultLines({ details: cancelledRun }, { expanded: false }, tagTheme);
		assert.ok(cancelledLines[0].includes("[muted:⊘]"));
		assert.equal(cancelledLines[1], "  [error:Cancelled by user]");
	});

	test("expanded card reveals full plumbing and ANSI-sanitized pane/output", () => {
		const run = makeRun({
			status: "failed",
			error: "L1\nL2\nL3\nL4",
		});
		const lines = renderLifecycleResultLines({ details: run }, { expanded: true }, plainTheme);
		const joined = lines.join("\n");

		assert.ok(joined.includes("L4"), "expanded mode shows all error lines");
		assert.ok(joined.includes("model: anthropic/claude-sonnet-4-5 (medium)"));
		assert.ok(!joined.includes("tmux:"));
		assert.ok(joined.includes("attach: pi --attach-subagent 947a1234-0000-4000-8000-000000000000"));
		assert.ok(joined.includes("child session: /tmp/runs/947a1234/session/child.jsonl"));
		assert.ok(joined.includes("report: /tmp/runs/947a1234/report.md"));
		assert.ok(joined.includes("pane line 1\n    pane line 2"), "non-SGR CSI erase stripped from pane");
		assert.ok(!joined.includes("\x1b[2J"));
		assert.ok(joined.includes("\x1b[32mraw output line 2\x1b[0m"), "SGR color preserved in output");
	});

	test("handles list, wait timeout, plan fallback, and empty details shapes", () => {
		const run1 = makeRun({ id: "1111aaaa", role: "explore" });
		const run2 = makeRun({ id: "2222bbbb", role: "coder", status: "failed", error: "boom", report: undefined });
		const waitLines = renderLifecycleResultLines(
			{ details: { runs: [run1, run2], timedOut: true, ended: false } },
			{ expanded: false },
			plainTheme,
		);
		assert.equal(waitLines[0], "Timed out — some runs are still live");
		assert.ok(waitLines.some((l) => l.includes("explore#1111")));
		assert.ok(waitLines.some((l) => l.includes("coder#2222")));
		assert.ok(waitLines.some((l) => l.includes("boom")));

		const plan = makePlan();
		const stepRun = makeRun({ id: "947a1234-0000-4000-8000-000000000000", planId: plan.id, stepId: "step-a" });
		const standalone = makeRun({ id: "3333cccc", role: "reviewer" });
		const statusLines = renderLifecycleResultLines(
			{ details: { runs: [stepRun, standalone], plans: [plan] } },
			{ expanded: false },
			plainTheme,
		);
		const statusJoined = statusLines.join("\n");
		assert.ok(statusJoined.includes("reviewer#3333"));
		const planHeaderIdx = statusLines.findIndex((l) => l.includes("Plan #plan"));
		assert.ok(planHeaderIdx > 0, "plan renders after standalone runs");
		assert.ok(
			!statusLines.slice(0, planHeaderIdx).some((l) => l.includes("explore#947a")),
			"plan step runs do not appear as standalone rows",
		);
		assert.ok(statusJoined.includes("Wave 1"));
		assert.ok(statusJoined.includes("explore#947a"));
		assert.ok(statusJoined.includes("Wave 2"));

		const emptyLines = renderLifecycleResultLines({ details: { runs: [], plans: [] } }, { expanded: false }, plainTheme);
		assert.deepEqual(emptyLines, ["No subagent runs in this session."]);
	});

	test("renders wave-grouped plan DAG cards with connectors, dependency tags, semantic colors, inline errors, and expanded plumbing", () => {
		const runA = makeRun({
			id: "aaaa1111-0000-4000-8000-000000000000",
			role: "explore",
			status: "completed",
			planId: "abcd9999",
			stepId: "scan",
		});
		const runB = makeRun({
			id: "bbbb2222-0000-4000-8000-000000000000",
			role: "coder",
			status: "failed",
			planId: "abcd9999",
			stepId: "patch",
			report: undefined,
			error: "Patch failed line 1\nPatch failed line 2\nPatch failed line 3\nPatch failed line 4 clipped",
			tmuxSession: "pi-sub-bbbb2222",
			attachCommand: "pi --attach-subagent bbbb2222",
			sessionFile: "/tmp/runs/bbbb2222/session.jsonl",
			pane: "pane err 1\x1b[2J\npane err 2",
			output: "\x1b[31mfailed output\x1b[0m",
		});
		const runC = makeRun({
			id: "cccc3333-0000-4000-8000-000000000000",
			role: "reviewer",
			status: "running",
			finishedAt: undefined,
			report: undefined,
			usage: undefined,
			activity: { sequence: 1, updatedAt: 5_000, phase: "active", turns: 2 },
			planId: "abcd9999",
			stepId: "lint",
		});

		const dagPlan: PlanRecord = {
			id: "abcd9999-plan",
			createdAt: 1_000,
			policy: "stop",
			status: "running",
			reason: 'Step "patch" failed: Patch failed line 1',
			steps: [
				{
					id: "scan",
					task: "scan repo",
					cwd: "/tmp/project",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					thinking: "medium",
					handoff: "standalone",
					trusted: true,
					dependsOn: [],
					retries: 0,
					attempts: 1,
					runIds: [runA.id],
					status: "completed",
				},
				{
					id: "lint",
					task: "lint repo",
					cwd: "/tmp/project",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					thinking: "medium",
					handoff: "standalone",
					trusted: true,
					dependsOn: [],
					retries: 0,
					attempts: 1,
					runIds: [runC.id],
					status: "running",
				},
				{
					id: "patch",
					task: "patch code",
					cwd: "/tmp/project",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					thinking: "medium",
					handoff: "standalone",
					trusted: true,
					dependsOn: ["scan"],
					retries: 1,
					attempts: 2,
					runIds: [runB.id],
					status: "failed",
				},
				{
					id: "verify",
					task: "verify fix",
					cwd: "/tmp/project",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					thinking: "medium",
					handoff: "standalone",
					trusted: true,
					dependsOn: ["patch", "lint"],
					retries: 0,
					attempts: 0,
					runIds: [],
					status: "cancelled",
				},
			],
		};

		const collapsed = renderLifecycleResultLines(
			{ details: { plan: dagPlan, runs: [runA, runB, runC] } },
			{ expanded: false, spinnerTick: 2, now: 10_000 },
			tagTheme,
		);
		const collapsedText = collapsed.join("\n");

		// Progress header with counts, policy, and reason
		assert.ok(collapsed[0].includes("[toolTitle:*Plan #abcd*]"));
		assert.ok(collapsed[0].includes("1/4 done · 1 active · 0 queued · 1 failed · 1 cancelled · policy stop"));
		assert.ok(collapsedText.includes('Step "patch" failed: Patch failed line 1'));

		// Wave grouping with tree connectors and dependency tags
		assert.ok(collapsedText.includes("[dim:*Wave 1*]"));
		assert.ok(collapsedText.includes("[muted:├─] [success:✓] [accent:*scan*] [muted:explore#aaaa]"));
		assert.ok(collapsedText.includes(`[muted:└─] [accent:${SPINNER_FRAMES[2]}] [accent:*lint*] [muted:reviewer#cccc]`));
		assert.ok(collapsedText.includes("[dim:*Wave 2*]"));
		assert.ok(collapsedText.includes("[muted:└─] [error:✗] [accent:*patch*] [muted:coder#bbbb] [muted:← scan] [muted:attempt 2/2]"));
		assert.ok(collapsedText.includes("[dim:*Wave 3*]"));
		assert.ok(collapsedText.includes("[muted:└─] [muted:⊘] [accent:*verify*] [muted:← patch, lint]"));

		// Collapsed failed step shows up to 3 error lines in error color, hides plumbing
		assert.ok(collapsedText.includes("[error:Patch failed line 1]"));
		assert.ok(collapsedText.includes("[error:Patch failed line 3]"));
		assert.ok(!collapsedText.includes("Patch failed line 4 clipped"));
		assert.ok(!collapsedText.includes("tmux:"));
		assert.ok(!collapsedText.includes("attach:"));
		assert.ok(!collapsedText.includes("child session:"));
		assert.ok(!collapsedText.includes("report:"));
		assert.ok(!collapsedText.includes("pane err 1"));

		// Expanded reveals full error lines, plumbing, and sanitized pane/output
		const expanded = renderLifecycleResultLines(
			{ details: { plan: dagPlan, runs: [runA, runB, runC] } },
			{ expanded: true, spinnerTick: 2, now: 10_000 },
			plainTheme,
		);
		const expandedText = expanded.join("\n");
		assert.ok(expandedText.includes("Patch failed line 4 clipped"));
		assert.ok(expandedText.includes("model: anthropic/claude-sonnet-4-5 (medium)"));
		assert.ok(!expandedText.includes("tmux:"));
		assert.ok(expandedText.includes("attach: pi --attach-subagent bbbb2222"));
		assert.ok(expandedText.includes("child session: /tmp/runs/bbbb2222/session.jsonl"));
		assert.ok(expandedText.includes("report: /tmp/runs/947a1234/report.md"));
		assert.ok(expandedText.includes("pane err 1\n        pane err 2"));
		assert.ok(!expandedText.includes("\x1b[2J"));
		assert.ok(expandedText.includes("\x1b[31mfailed output\x1b[0m"));
	});

	test("Text component wrappers renderLifecycleCall and renderLifecycleResult render cleanly", () => {
		const callComp = renderLifecycleCall("subagent_cancel", { id: "947a1234" }, plainTheme);
		assert.deepEqual(callComp.render(80).map((l) => l.trimEnd()), ["subagent_cancel #947a"]);

		const resComp = renderLifecycleResult({ details: makeRun() }, { expanded: false }, plainTheme);
		const rendered = resComp.render(160);
		assert.equal(rendered.length, 1);
		assert.ok(rendered[0].includes("explore#947a"));
	});
});

describe("lifecycle harness tool card wiring", () => {
	test("all six lifecycle tools expose renderCall and renderResult respecting options.expanded without altering LLM text", async () => {
		await withHarness(undefined, async (h) => {
			const expectedTools: LifecycleToolName[] = [
				"subagent",
				"subagent_wait",
				"subagent_status",
				"subagent_resume",
				"subagent_cancel",
				"subagent_interrupt",
			];

			for (const name of expectedTools) {
				const tool = h.tools.get(name);
				assert.ok(tool, `expected tool ${name} to be registered`);
				assert.equal(typeof tool.renderCall, "function", `${name} must define renderCall`);
				assert.equal(typeof tool.renderResult, "function", `${name} must define renderResult`);
			}

			// Launch a run and verify plain-text LLM payload + card rendering.
			const launched = await h.call("subagent", { task: "Check card rendering", role: "explore" });
			assert.ok(launched.text.includes("Attach:"), "LLM plain-text payload still includes Attach");
			const run = launched.details as unknown as RunRecord;
			await h.waitForChild(run.id);

			const subagentTool = h.tools.get("subagent")!;
			const subagentCall = (subagentTool.renderCall as (a: unknown, t: Theme) => { render: (w: number) => string[] })(
				{ task: "Check card rendering", role: "explore" },
				plainTheme,
			);
			assert.ok(subagentCall.render(120).join("\n").includes("subagent explore Check card rendering"));

			const collapsedSubagent = (
				subagentTool.renderResult as (r: unknown, o: { expanded: boolean; isPartial: boolean }, t: Theme) => { render: (w: number) => string[] }
			)({ content: [{ type: "text", text: launched.text }], details: launched.details }, { expanded: false, isPartial: false }, plainTheme);
			const collapsedText = collapsedSubagent.render(160).join("\n");
			assert.ok(collapsedText.includes(`explore#${run.id.slice(0, 4)}`));
			assert.ok(!collapsedText.includes("attach:"));

			const expandedSubagent = (
				subagentTool.renderResult as (r: unknown, o: { expanded: boolean; isPartial: boolean }, t: Theme) => { render: (w: number) => string[] }
			)({ content: [{ type: "text", text: launched.text }], details: launched.details }, { expanded: true, isPartial: false }, plainTheme);
			const expandedText = expandedSubagent.render(160).join("\n");
			assert.ok(!expandedText.includes("tmux:"));
			assert.ok(expandedText.includes("attach:"));

			// Status, interrupt, cancel, wait, resume renderCall/renderResult checks.
			const statusRes = await h.call("subagent_status", { id: run.id });
			const statusTool = h.tools.get("subagent_status")!;
			const statusCollapsed = (
				statusTool.renderResult as (r: unknown, o: { expanded: boolean; isPartial: boolean }, t: Theme) => { render: (w: number) => string[] }
			)({ content: [{ type: "text", text: statusRes.text }], details: statusRes.details }, { expanded: false, isPartial: false }, plainTheme)
				.render(160)
				.join("\n");
			assert.ok(statusCollapsed.includes(`explore#${run.id.slice(0, 4)}`));
			assert.ok(!statusCollapsed.includes("tmux:"));

			const interruptRes = await h.call("subagent_interrupt", { id: run.id });
			const interruptTool = h.tools.get("subagent_interrupt")!;
			const interruptCall = (interruptTool.renderCall as (a: unknown, t: Theme) => { render: (w: number) => string[] })(
				{ id: run.id },
				plainTheme,
			);
			assert.ok(interruptCall.render(80).join("\n").includes(`subagent_interrupt #${run.id.slice(0, 4)}`));
			const interruptExpanded = (
				interruptTool.renderResult as (r: unknown, o: { expanded: boolean; isPartial: boolean }, t: Theme) => { render: (w: number) => string[] }
			)({ content: [{ type: "text", text: interruptRes.text }], details: interruptRes.details }, { expanded: true, isPartial: false }, plainTheme)
				.render(160)
				.join("\n");
			assert.ok(interruptExpanded.includes("attach:"));

			const cancelRes = await h.call("subagent_cancel", { id: run.id });
			const cancelTool = h.tools.get("subagent_cancel")!;
			const cancelCollapsed = (
				cancelTool.renderResult as (r: unknown, o: { expanded: boolean; isPartial: boolean }, t: Theme) => { render: (w: number) => string[] }
			)({ content: [{ type: "text", text: cancelRes.text }], details: cancelRes.details }, { expanded: false, isPartial: false }, plainTheme)
				.render(160)
				.join("\n");
			assert.ok(cancelCollapsed.includes(`explore#${run.id.slice(0, 4)}`));
			assert.ok(!cancelCollapsed.includes("tmux:"));

			const waitRes = await h.call("subagent_wait", { id: run.id, timeoutMs: 0 });
			const waitTool = h.tools.get("subagent_wait")!;
			const waitExpanded = (
				waitTool.renderResult as (r: unknown, o: { expanded: boolean; isPartial: boolean }, t: Theme) => { render: (w: number) => string[] }
			)({ content: [{ type: "text", text: waitRes.text }], details: waitRes.details }, { expanded: true, isPartial: false }, plainTheme)
				.render(160)
				.join("\n");
			assert.ok(!waitExpanded.includes("tmux:"));
			assert.ok(waitExpanded.includes("attach:"));

			const resumeTool = h.tools.get("subagent_resume")!;
			const resumeCall = (resumeTool.renderCall as (a: unknown, t: Theme) => { render: (w: number) => string[] })(
				{ id: run.id, message: "Continue" },
				plainTheme,
			);
			assert.ok(resumeCall.render(80).join("\n").includes(`subagent_resume #${run.id.slice(0, 4)} Continue`));
		});
	});

	test("sanitizes ANSI and control characters in task and message previews", () => {
		const callLines = renderLifecycleCallLines(
			"subagent",
			{ task: "scan\x1b]0;evil\x07 \x1b[>4;2m\x1b[2Jrepo\r\x08now", role: "explore" },
			plainTheme,
		);
		const callText = callLines.join("\n");
		assert.equal(callText.includes("\x1b]"), false);
		assert.equal(callText.includes("\x1b[>4;2m"), false);
		assert.equal(callText.includes("\x1b[2J"), false);
		assert.equal(callText.includes("\r"), false);
		assert.equal(callText.includes("\x08"), false);
		assert.match(callText, /scan reponow/);
	});

	test("truncates long SGR-styled task and summary previews without broken escape sequences", () => {
		const longTask = `\x1b[38;2;255;0;0m${"x".repeat(130)}\x1b[0m`;
		const longSummary = `\x1b[32m${"y".repeat(180)}\x1b[0m`;
		const callText = renderLifecycleCallLines("subagent", { task: longTask, role: "explore" }, plainTheme).join("\n");
		const resultText = renderLifecycleResultLines(
			{ details: makeRun({ task: longTask, report: { artifactPath: "/tmp/r.md", artifactBytes: 10, truncated: false, status: "ok", summary: longSummary } }) },
			{},
			plainTheme,
		).join("\n");

		for (const text of [callText, resultText]) {
			assert.ok(text.includes("…"), "expected ellipsis truncation");
			const escMatches = text.match(/\x1b[^\x1b]*/g) ?? [];
			for (const seq of escMatches) {
				assert.match(seq, /^\x1b\[[0-9;:]*m/, `malformed escape sequence: ${JSON.stringify(seq)}`);
			}
			assert.ok(text.includes("\x1b[0m"), "SGR style must remain closed after truncation");
		}
	});
});
