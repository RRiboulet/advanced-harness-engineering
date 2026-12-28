// Regression tests for codemode's inline tool catalog under `mode: "only"`
// and its prompt section rendering in pi 1.10.0+.
//
// In `codemode.mode = "only"`, pi hides direct tool declarations (including
// `subagent`) via `prepareLoadout` and lists callable tools inside the
// `codemode` prompt section via `createCodemodeSection`: active `direct` tools
// are always inlined, while `codemode`-exposure tools (such as `subagent_wait`
// and the other management tools) are selected cheapest-first up to `budget`.

import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { ToolDefinition, ToolInfo } from "@earendil-works/pi-coding-agent";
import jiraExtension from "../../../jira/index.ts";
import orchestratorExtension from "../../../orchestrator/index.ts";
import todosExtension from "../../../todos.ts";
import subagentExtension from "../../index.ts";
import { createFakeHost } from "../fake-pi.ts";
import { withTempAgentDir } from "../helpers.ts";

const piCodingAgentEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const piDistDir = path.dirname(piCodingAgentEntry);

const INLINE_BUDGET = 3_000;

const { createCodemodeSection, createCodemodeToolDefinition } = (await import(
	path.join(piDistDir, "extensions/codemode/tool.js")
)) as {
	createCodemodeSection: (
		tools: readonly ToolInfo[],
		pending: readonly unknown[],
		active: ReadonlySet<string>,
		mode: "on" | "only",
		budget: number,
	) => string | undefined;
	createCodemodeToolDefinition: (options?: {
		getMode?: () => "on" | "only";
	}) => {
		prepareLoadout?: (loadout: {
			declared: ToolDefinition[];
			callable: ToolDefinition[];
			getExposure: (name: string) => string;
			getNamespace: (name: string) => { name: string; description?: string } | undefined;
			getPromptGuidelines: (name: string) => string[];
		}) => {
			descriptions?: Record<string, string>;
			hiddenDeclarations?: string[];
		};
	};
};

const { SETTINGS_DEFAULTS } = (await import(path.join(piDistDir, "core/settings-defaults.js"))) as {
	SETTINGS_DEFAULTS: {
		codemode: {
			mode: "on" | "only";
			inlineBudget: number;
		};
	};
};

const { createCodingToolDefinitions } = (await import(path.join(piDistDir, "core/tools/index.js"))) as {
	createCodingToolDefinitions: (cwd: string) => ToolDefinition[];
};

async function collectRealisticToolset(): Promise<Map<string, ToolDefinition>> {
	return withTempAgentDir(async () => {
		const tools = new Map<string, ToolDefinition>();
		for (const def of createCodingToolDefinitions(process.cwd())) {
			tools.set(def.name, def as ToolDefinition);
		}

		const host = createFakeHost({
			sessionId: "codemode-catalog-test",
			cwd: process.cwd(),
			trusted: true,
			model: { provider: "example-anthropic", id: "frontier-model" },
		});

		let activeTools = ["read", "bash", "edit", "write", "codemode", "tool_search"];
		const pi = host.pi as unknown as {
			registerTool: (def: ToolDefinition) => void;
			registerFlag: (name: string, opts?: unknown) => void;
			getFlag: (name: string) => unknown;
			registerMessageRenderer: () => void;
			registerShortcut: () => void;
			getThinkingLevel: () => string;
			getActiveTools: () => string[];
			setActiveTools: (names: string[]) => void;
		};
		const origRegisterTool = pi.registerTool.bind(pi);
		pi.registerTool = (def: ToolDefinition) => {
			tools.set(def.name, def);
			origRegisterTool(def);
		};
		pi.registerFlag = () => {};
		pi.getFlag = () => undefined;
		pi.registerMessageRenderer = () => {};
		pi.registerShortcut = () => {};
		pi.getThinkingLevel = () => "medium";
		pi.getActiveTools = () => [...activeTools];
		pi.setActiveTools = (names: string[]) => {
			activeTools = [...names];
		};

		subagentExtension(host.pi);
		orchestratorExtension(host.pi, { role: "parent" });
		todosExtension(host.pi);
		jiraExtension(host.pi);

		await host.fire("session_start", {});
		await host.fire("session_shutdown", {});
		return tools;
	});
}

function toToolInfos(tools: Map<string, ToolDefinition>): ToolInfo[] {
	return [...tools.values()].map((tool) => ({
		...(tool as unknown as ToolInfo),
		exposure: ((tool as { exposure?: string }).exposure ?? "direct") as ToolInfo["exposure"],
	}));
}

test("mode: 'only' with 3,000-token inline budget includes subagent and core tools", async () => {
	assert.equal(SETTINGS_DEFAULTS.codemode.inlineBudget, 0);

	const tools = await collectRealisticToolset();
	const allTools = [...tools.values()];
	const getExposure = (name: string) => (tools.get(name) as { exposure?: string } | undefined)?.exposure ?? "direct";
	const declared = allTools.filter((tool) => getExposure(tool.name) === "direct");
	const active = new Set(declared.map((tool) => tool.name));

	const codemode = createCodemodeToolDefinition({ getMode: () => "only" });
	assert.ok(codemode.prepareLoadout, "codemode defines prepareLoadout");

	const result = codemode.prepareLoadout({
		declared,
		callable: allTools,
		getExposure,
		getNamespace: (name) =>
			(tools.get(name) as { namespace?: { name: string; description?: string } } | undefined)?.namespace,
		getPromptGuidelines: (name) => tools.get(name)?.promptGuidelines ?? [],
	});

	assert.equal(getExposure("jira_get_issue"), "deferred", "jira tools should resolve to deferred exposure");

	assert.ok(
		result.hiddenDeclarations?.includes("subagent"),
		"mode: 'only' hides subagent's direct declaration, so inline catalog inclusion is critical",
	);

	const description = createCodemodeSection(toToolInfos(tools), [], active, "only", INLINE_BUDGET) ?? "";
	assert.ok(
		description.includes("### `subagent`"),
		`subagent must be included in codemode's inline catalog under mode: 'only' (3,000-token budget); got ${description.length} chars`,
	);

	for (const essential of [
		"read",
		"bash",
		"edit",
		"write",
		"todo",
		"subagent",
		"subagent_wait",
		"subagent_status",
		"subagent_cancel",
		"subagent_interrupt",
		"subagent_resume",
		"subagent_clean",
	]) {
		assert.ok(
			description.includes(`### \`${essential}\``),
			`essential tool \`${essential}\` should fit inside the 3,000-token inline catalog`,
		);
	}
});

test("createCodemodeSection preserves subagent's essential contract details within budget", async () => {
	const tools = await collectRealisticToolset();
	const allTools = [...tools.values()];
	const active = new Set(
		allTools
			.filter((tool) => ((tool as { exposure?: string }).exposure ?? "direct") === "direct")
			.map((tool) => tool.name),
	);

	const description = createCodemodeSection(toToolInfos(tools), [], active, "only", INLINE_BUDGET) ?? "";

	const subagentStart = description.indexOf("### `subagent`");
	assert.notEqual(subagentStart, -1, "subagent section must be rendered");
	const nextHeading = description.indexOf("\n### `", subagentStart + 1);
	const subagentSection = nextHeading === -1 ? description.slice(subagentStart) : description.slice(subagentStart, nextHeading);

	for (const term of ["role", "task", "tasks", "dependsOn", "failurePolicy", "handoff", "subagent_wait"]) {
		assert.ok(subagentSection.includes(term), `subagent catalog section must preserve '${term}'`);
	}
});
