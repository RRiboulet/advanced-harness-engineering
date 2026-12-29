import assert from "node:assert/strict";
import { test } from "node:test";

import {
	DEFAULT_DELEGATION_CONFIG,
	formatCompactSkillsForPrompt,
	formatDelegationSection,
	formatModeDirective,
} from "../../orchestrator/delegation.ts";
import { createFakeHost } from "./fake-pi.ts";
import { withEnv } from "./helpers.ts";
import { withHarness } from "./support/lifecycle-harness.ts";
import todosExtension from "../../todos.ts";
import webSearchExtension from "../../web-search.ts";

test("wave2-08: candidate delegation guidance stays model-judged, cache-stable, capability-complete, and compact", () => {
	const defaultCfg = { ...DEFAULT_DELEGATION_CONFIG, mode: "warn" as const };
	const adaptiveCfg = { ...defaultCfg, adaptiveGuidance: true };
	const defaultSection = formatDelegationSection(defaultCfg);
	const compact = formatDelegationSection(adaptiveCfg);

	assert.match(compact, /^## Pragmatic Orchestrator Delegation \(warn\)/m);
	assert.match(compact, /Model-judged guidance \(advisory only; you decide strategy\)/);
	assert.match(compact, /not a router or authority/i);
	assert.match(compact, /no classifier selects workflow/i);
	assert.match(compact, /simple, known-file, typo, or QA/i);
	assert.match(compact, /proportional verification/i);
	assert.match(compact, /complex, multi-file, ambiguous, or high-risk/i);
	assert.match(compact, /planning, delegation, and independent review\/security/i);
	assert.doesNotMatch(compact, /Delegate by default|always delegate/i);

	// Capability inventory: every role, its routing details, and the safety/verification gates remain.
	for (const role of ["explore", "research", "oracle", "coder", "reviewer", "security-reviewer"]) {
		assert.match(compact, new RegExp(`\\b${role}\\b`));
	}
	assert.match(compact, /read,grep,find,ls,bash/);
	assert.match(compact, /thinking/i);
	assert.match(compact, /Pass `role` on `subagent`/);
	assert.match(compact, /delegation-playbook/);
	assert.match(compact, /Parallelize/);
	assert.match(compact, /Verify \(`prove-it-works`\)/);
	assert.match(compact, /orchestrator_record_review/);
	assert.match(compact, /security-reviewer/);
	assert.match(compact, /subagent\(\{ role: "coder" \}\)/);
	assert.match(compact, /Escape: `!direct`/);
	assert.match(compact, /\/delegation \[enforce\|warn\|off\|direct/);

	assert.ok(
		compact.length < defaultSection.length,
		`candidate section must be smaller than default (${compact.length} vs ${defaultSection.length})`,
	);
	assert.ok(compact.length <= 2200, `candidate section must stay compact, got ${compact.length}`);

	// Cache stability: the static section is byte-identical across turn modes.
	for (const mode of ["security", "review", "debug", "implement", "quick-fix", "qa"] as const) {
		assert.match(
			formatModeDirective(mode, adaptiveCfg.discoveryBudgets[mode], true),
			new RegExp(`^Mode: ${mode} \\(direct discovery budget: ${adaptiveCfg.discoveryBudgets[mode]}; advisory only — model judgment decides\\)\\.`),
		);
	}
});

test("wave2-08: compact skills listing preserves every model-invoked name, description, and path while excluding locked skills", () => {
	const root = "/tmp/example/skills";
	const skills = [
		{ name: "alpha", description: "Alpha does A. Use when A.", filePath: `${root}/alpha/SKILL.md`, disableModelInvocation: false },
		{ name: "beta", description: "Beta does B. Use when B.", filePath: `${root}/beta/SKILL.md`, disableModelInvocation: false },
		{ name: "locked", description: "Locked skill.", filePath: `${root}/locked/SKILL.md`, disableModelInvocation: true },
	];
	const compact = formatCompactSkillsForPrompt(skills);
	assert.ok(compact.length > 0);
	assert.match(compact, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	for (const visible of skills.filter((skill) => !skill.disableModelInvocation)) {
		assert.match(compact, new RegExp(`\\b${visible.name}\\b`));
		assert.ok(compact.includes(visible.description), `must preserve description for ${visible.name}`);
		assert.ok(compact.includes(`${visible.name}/SKILL.md`), `must preserve path for ${visible.name}`);
	}
	assert.doesNotMatch(compact, /\blocked\b/);
	assert.ok(
		compact.length < 700,
		`compact skills listing must be shorter than the XML layout, got ${compact.length}`,
	);
	assert.equal(formatCompactSkillsForPrompt([]), "");
	assert.equal(
		formatCompactSkillsForPrompt([skills[2]!]),
		"",
		"locked-only skills must not be advertised to the model",
	);
});

test("wave2-08: candidate tool descriptions shrink opt-in while schemas and reachability stay intact", async () => {
	await withEnv({ PI_HARNESS_ADAPTIVE: undefined }, async () => {
		let defaultTodo: Record<string, unknown> | undefined;
		todosExtension({
			on: () => undefined,
			registerTool: (tool: Record<string, unknown>) => {
				defaultTodo = tool;
			},
			registerCommand: () => undefined,
		} as never);
		assert.ok(defaultTodo);
		await withEnv({ PI_HARNESS_ADAPTIVE: "1" }, async () => {
			const tools: Record<string, unknown>[] = [];
			todosExtension({
				on: () => undefined,
				getActiveTools: () => ["read", "bash", "edit", "write", "codemode"],
				registerTool: (tool: Record<string, unknown>) => {
					tools.push(tool);
				},
				registerCommand: () => undefined,
			} as never);
			const candidateTodo = tools.at(-1);
			assert.ok(candidateTodo);
			assert.ok(
				String(candidateTodo.description).length < String(defaultTodo!.description).length,
				"candidate todo description must be compact",
			);
			assert.deepEqual(candidateTodo.parameters, defaultTodo!.parameters);
			assert.equal(candidateTodo.exposure, "codemode", "todo remains reachable through codemode");

			const host = createFakeHost({ sessionId: "wave2-08-tools" });
			host.pi.getAllTools = () => [...host.tools.values()] as ReturnType<typeof host.pi.getAllTools>;
			host.pi.getActiveTools = () => ["read", "bash", "edit", "write", "codemode"];
			webSearchExtension(host.pi);
			await host.fire("session_start");
			for (const name of ["web_search", "web_fetch"]) {
				const tool = host.tools.get(name);
				assert.ok(tool, `${name} must remain registered`);
				assert.equal(tool.exposure, "codemode", `${name} remains reachable through codemode`);
			}
		});
	});

	// Candidate web descriptions used when discovery is unavailable stay compact too.
	await withEnv({ PI_HARNESS_ADAPTIVE: undefined }, async () => {
		const host = createFakeHost({ sessionId: "wave2-08-web-default" });
		host.pi.getAllTools = () => [...host.tools.values()] as ReturnType<typeof host.pi.getAllTools>;
		webSearchExtension(host.pi);
		await host.fire("session_start");
		assert.equal(host.tools.get("web_search")!.exposure, undefined);
		assert.equal(host.tools.get("web_fetch")!.exposure, undefined);
	});

	await withEnv({ PI_HARNESS_ADAPTIVE: "1" }, async () => {
		await withHarness({ activeTools: ["read", "bash", "edit", "write", "codemode"] }, async (h) => {
			const subagent = h.tools.get("subagent")!;
			assert.ok(subagent, "subagent must stay registered");
			const desc = String(subagent.description);
			assert.ok(desc.includes("subagent"), "compact subagent description remains descriptive");
			assert.ok(desc.length < 300, `compact subagent description, got ${desc.length}`);
			assert.equal(h.toolExposure("subagent"), undefined, "subagent stays directly declared");
			assert.ok(
				(subagent.parameters as { properties?: Record<string, unknown> }).properties?.tasks,
				"subagent task-plan schema stays intact",
			);
		});
	});
});
