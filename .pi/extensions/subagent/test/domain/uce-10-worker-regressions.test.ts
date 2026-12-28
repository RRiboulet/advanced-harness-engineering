import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { AgentSession, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

import { createCapabilityRegistry, type WorkerGrant } from "../../../orchestrator/events.ts";
import { buildWorkerBrief, forkLiveBranch, type ParentBranchEntry } from "../../handoff.ts";
import { createSubagentExtension, type RunRecord } from "../../index.ts";
import { sanitizeWorkerContext, type WorkerBriefInput } from "../../worker-brief.ts";
import { createFakeHost } from "../fake-pi.ts";
import { waitFor, withEnv, withTempAgentDir } from "../helpers.ts";
import { withHarness } from "../support/lifecycle-harness.ts";

const SENTINEL = "UCE10_TEST_ONLY_CREDENTIAL_SENTINEL";
const SDK_ENTRY = import.meta.resolve("@earendil-works/pi-coding-agent");
const { applyToolModifiers, getToolListError } = (await import(new URL("./core/settings-manager.js", SDK_ENTRY).href)) as {
	applyToolModifiers: (base: readonly string[], entries: readonly string[]) => string[];
	getToolListError: (entries: readonly string[]) => string | undefined;
};
const { parseArgs } = (await import(new URL("./cli/args.js", SDK_ENTRY).href)) as {
	parseArgs: (args: string[]) => { tools?: string[]; noTools?: boolean; diagnostics: { type: string; message: string }[] };
};

function authorityBranch(): ParentBranchEntry[] {
	return [
		{
			type: "message",
			id: "parent-system",
			parentId: null,
			message: {
				role: "system",
				content: "PARENT SYSTEM AUTHORITY",
				toolsAdded: [{ name: "read" }, { name: "write" }, { name: "grep" }],
			},
		},
		{
			type: "custom",
			id: "parent-unlock",
			parentId: "parent-system",
			customType: "orchestrator-policy-skill-unlock",
			data: { skill: "to-spec" },
		},
		{
			type: "message",
			id: "user",
			parentId: "parent-unlock",
			message: { role: "user", content: [{ type: "text", text: "conversation to retain" }] },
		},
		{
			type: "compaction",
			id: "compaction",
			parentId: "user",
			summary: "conversational summary",
			firstKeptEntryId: "parent-system",
			systemMessage: { role: "system", content: "COMPACTION AUTHORITY", toolsAdded: [{ name: "write" }] },
		},
		{
			type: "message",
			id: "leaf",
			parentId: "compaction",
			message: { role: "assistant", content: [{ type: "text", text: "live leaf" }] },
		},
	];
}

async function writeFork(branch: ParentBranchEntry[]): Promise<{ dir: string; file: string }> {
	const dir = await mkdtemp(path.join(tmpdir(), "uce-10-fork-"));
	const file = path.join(dir, "fork.jsonl");
	await forkLiveBranch({ sessionFile: file, branch, id: "worker", cwd: "/work", parentSession: "/parent.jsonl" });
	return { dir, file };
}

async function forkEntries(file: string): Promise<Record<string, unknown>[]> {
	return (await readFile(file, "utf8"))
		.trim()
		.split("\n")
		.slice(1)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function restoreToolsWithInstalledSdk(branch: readonly Record<string, unknown>[]): string[] {
	let active = ["read"];
	const tools = new Map(["read", "bash", "edit", "write", "grep"].map((name) => [name, { name }]));
	const fake = {
		sessionManager: { getBranch: () => branch },
		_pendingToolNames: new Set<string>(),
		_restoredToolNames: new Set<string>(),
		_toolRegistry: tools,
		_baseToolDefinitions: tools,
		_isAllowedTool: () => true,
		_isActivatedOnRegistration: () => false,
		_setActiveTools: (names: string[]) => {
			active = [...names];
		},
	};
	const restore = Reflect.get(AgentSession.prototype, "_restoreToolsFromTranscript") as (this: unknown) => void;
	restore.call(fake);
	return active;
}

test("UCE-10 finding 4: fork projection removes authority entries and repairs compaction links", async () => {
	const { dir, file } = await writeFork(authorityBranch());
	try {
		const entries = await forkEntries(file);
		assert.deepEqual(entries.map((entry) => entry.id), ["user", "compaction", "leaf"]);
		assert.deepEqual(entries.map((entry) => entry.parentId), [null, "user", "compaction"]);
		const compaction = entries[1]!;
		assert.equal(compaction.firstKeptEntryId, "user");
		assert.equal(Object.hasOwn(compaction, "systemMessage"), false);
		assert.equal(JSON.stringify(entries).includes("PARENT SYSTEM AUTHORITY"), false);
		assert.equal(JSON.stringify(entries).includes("orchestrator-policy-skill-unlock"), false);

		const manager = SessionManager.open(file);
		assert.equal(manager.getLeafId(), "leaf");
		assert.equal(JSON.stringify(manager.buildSessionContext()).includes("COMPACTION AUTHORITY"), false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("UCE-10 finding 4: installed SDK restoration cannot widen a forked read-only loadout", async () => {
	const { dir, file } = await writeFork(authorityBranch());
	try {
		const manager = SessionManager.open(file);
		assert.deepEqual(restoreToolsWithInstalledSdk([]), ["read"]);
		assert.deepEqual(restoreToolsWithInstalledSdk(manager.getBranch() as Record<string, unknown>[]), ["read"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("UCE-10 finding 4: a production fork cannot unlock a skill in the real worker session_start handler", async () => {
	await withHarness({ sessionManager: "liveBranch", confirmAnswer: true }, async (harness) => {
		const manager = harness.ctx.sessionManager as unknown as {
			getLeafId: () => string;
			getBranch: () => Record<string, unknown>[];
		};
		manager.getLeafId = () => "leaf";
		manager.getBranch = () => [
			{
				type: "custom",
				id: "parent-unlock",
				parentId: null,
				customType: "orchestrator-policy-skill-unlock",
				data: { skill: "to-spec" },
			},
			{
				type: "message",
				id: "leaf",
				parentId: "parent-unlock",
				message: { role: "user", content: [{ type: "text", text: "review this" }] },
			},
		];
		const run = (await harness.call("subagent", {
			task: "review without inherited authority",
			role: "reviewer",
			handoff: "fork",
			tools: ["read"],
		})).details as RunRecord;
		const entries = await forkEntries(run.sessionFile!);

		await withEnv(
			{
				PI_SUBAGENT_CHILD: "1",
				PI_TMUX_SUBAGENT_CHILD: undefined,
				PI_SUBAGENT_RPC: "1",
				PI_ORCHESTRATOR_ROLE: "worker",
				PI_SUBAGENT_ROLE: "reviewer",
				PI_SUBAGENT_CAPABILITIES: undefined,
				PI_ALLOW_CAPABILITIES: "",
			},
			async () => {
				const worker = createFakeHost({ branch: entries, cwd: run.cwd, hasUI: true, mode: "rpc" });
				createSubagentExtension()(worker.pi);
				await worker.fire("session_start", { reason: "startup" });
				const decision = (await worker.fire("tool_call", {
					toolName: "read",
					input: { path: "skills/to-spec/SKILL.md" },
				})) as { block?: boolean; reason?: string } | undefined;
				assert.equal(decision?.block, true, "the parent unlock was replayed by the worker");
				assert.match(decision?.reason ?? "", /to-spec|user-only/i);
			},
		);
	});
});

test("UCE-10 finding 5: free-text and serialized credentials are absent from every production worker artifact", async () => {
	const forms = [
		`Cookie: session=${SENTINEL}`,
		`access=${SENTINEL}`,
		`access: ${SENTINEL}`,
		`refresh: ${SENTINEL}`,
		`refresh:${SENTINEL}`,
		`session :${SENTINEL}`,
		`{"refresh":"${SENTINEL}","ok":true}`,
		`{\\"access\\":\\"${SENTINEL}\\",\\"ok\\":true}`,
	];
	const cleaned = sanitizeWorkerContext({
		forms: forms.join("\n"),
		namespaces: "session:fixture rule:session:fixture",
	}) as { forms: string; namespaces: string };
	assert.equal(JSON.stringify(cleaned).includes(SENTINEL), false);
	assert.equal(cleaned.namespaces, "session:fixture rule:session:fixture");

	await withHarness({ sessionManager: "liveBranch", confirmAnswer: true }, async (harness) => {
		const manager = harness.ctx.sessionManager as unknown as { getBranch: () => Record<string, unknown>[] };
		manager.getBranch = () => [
			{
				type: "message",
				id: "e1",
				parentId: null,
				message: { role: "user", content: [{ type: "text", text: forms.join("\n") }] },
			},
			{
				type: "message",
				id: "e2",
				parentId: "e1",
				message: { role: "assistant", content: [{ type: "text", text: "acknowledged" }] },
			},
		];
		const run = (await harness.call("subagent", {
			task: forms.join("\n"),
			handoff: "fork",
			tools: ["read"],
		})).details as RunRecord;
		const child = await harness.waitForChild(run.id);
		await waitFor(() => child.commands.some((command) => command.type === "prompt"));
		const prompt = String(child.commands.find((command) => command.type === "prompt")?.message ?? "");
		const artifacts = {
			fork: await readFile(run.sessionFile!, "utf8"),
			brief: await readFile(path.join(run.runDir, "brief.json"), "utf8"),
			task: await readFile(path.join(run.runDir, "task.md"), "utf8"),
			prompt,
			record: JSON.stringify(run.workerBrief),
		};
		for (const [name, artifact] of Object.entries(artifacts)) {
			assert.equal(artifact.includes(SENTINEL), false, `${name} leaked the synthetic credential`);
		}
	});
});

async function withProject(defaultTools: string[], fn: (cwd: string) => Promise<void>): Promise<void> {
	await withTempAgentDir(async (agentDir) => {
		const cwd = path.join(agentDir, "project");
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ defaultTools }), "utf8");
		await fn(cwd);
	});
}

test("UCE-10 finding 8: ordered tool modifiers use child defaults and one resolved loadout", async () => {
	await withProject(["read", "bash", "edit"], async (cwd) => {
		await withHarness({ cwd, activeTools: ["read", "parent-only"] }, async (harness) => {
			const requested = ["+grep", "-edit", "+grep", "-bash", "+bash"];
			const defaults = SettingsManager.create(cwd, process.env.PI_CODING_AGENT_DIR).getDefaultTools() ?? [
				"read",
				"bash",
				"edit",
				"write",
			];
			const expected = applyToolModifiers(defaults, requested);
			const run = (await harness.call("subagent", { task: "ordered modifiers", tools: requested })).details as RunRecord;
			assert.deepEqual(run.tools, expected);
			assert.deepEqual(run.workerBrief?.grantedTools, expected);
			assert.equal(expected.includes("parent-only"), false);

			const parsed = parseArgs(harness.spawnedRpc[0]!.options.args);
			assert.deepEqual(parsed.diagnostics.filter((diagnostic) => diagnostic.type === "error"), []);
			assert.deepEqual(parsed.tools, expected);
			assert.equal(getToolListError(parsed.tools ?? []), undefined);

			await assert.rejects(
				() => harness.call("subagent", { task: "mixed tools", tools: ["read", "+grep"] }),
				/cannot be mixed/i,
			);
			assert.equal(harness.spawnedRpc.length, 1);
		});
	});
});

test("UCE-10 finding 8: an empty resolved ceiling is launched with --no-tools", async () => {
	await withProject(["read", "edit"], async (cwd) => {
		await withHarness({ cwd, activeTools: ["read", "edit"] }, async (harness) => {
			const run = (await harness.call("subagent", {
				task: "no tools",
				tools: ["-read", "-edit"],
			})).details as RunRecord;
			assert.deepEqual(run.tools, []);
			assert.deepEqual(run.workerBrief?.grantedTools, []);
			const parsed = parseArgs(harness.spawnedRpc[0]!.options.args);
			assert.equal(parsed.noTools, true);
			assert.equal(parsed.tools, undefined);
		});
	});
});

test("UCE-10 finding 8: explicit empty single and plan lists remain empty ceilings", async () => {
	await withProject(["read", "edit"], async (cwd) => {
		await withHarness({ cwd, activeTools: ["read", "edit"] }, async (harness) => {
			const single = (await harness.call("subagent", { task: "empty single", tools: [] })).details as RunRecord;
			assert.deepEqual(single.tools, []);
			assert.deepEqual(single.workerBrief?.grantedTools, []);
			assert.equal(parseArgs(harness.spawnedRpc[0]!.options.args).noTools, true);

			const planned = await harness.call("subagent", {
				tasks: [{ id: "empty", task: "empty plan", tools: [] }],
			});
			const run = (planned.details.runs as RunRecord[])[0]!;
			assert.deepEqual(run.tools, []);
			assert.deepEqual(run.workerBrief?.grantedTools, []);
			assert.equal(parseArgs(harness.spawnedRpc[1]!.options.args).noTools, true);
		});
	});
});

test("UCE-10 finding 8: production accepts more than 64 active catalog tools", async () => {
	await withProject(["read"], async (cwd) => {
		const tools = Array.from({ length: 65 }, (_, index) => `fixture-tool-${index}`);
		const registry = createCapabilityRegistry();
		registry.registerIntegration({
			id: "fixture-tools",
			defaultClass: "unknown",
			tools,
			activation: "Enable the fixture tool catalog.",
		});
		for (const tool of tools) {
			registry.registerTool({
				id: tool,
				integrationId: "fixture-tools",
				defaultClass: "unknown",
				activation: `Approve the exact ${tool} operation.`,
			});
		}
		await withHarness({ cwd, activeTools: tools, extensionDeps: { capabilityRegistry: registry } }, async (harness) => {
			const expected = (harness.pi.getActiveTools as () => string[])();
			assert.equal(expected.length >= 65, true);
			const run = (await harness.call("subagent", { task: "large catalog" })).details as RunRecord;
			assert.deepEqual(run.tools, expected);
			assert.deepEqual(run.workerBrief?.grantedTools, expected);
			assert.deepEqual(parseArgs(harness.spawnedRpc[0]!.options.args).tools, expected);
		});
	});
});

test("UCE-10 finding 8: brief tool and integration lists have no 64-entry cap but retain catalog validation", () => {
	const registry = createCapabilityRegistry();
	registry.registerRepo({ id: "repo:fixture", activation: "Select the fixture repo." });
	const tools: string[] = [];
	const integrations: string[] = [];
	for (let index = 0; index < 65; index += 1) {
		const tool = `fixture-tool-${index}`;
		const integration = `fixture-integration-${index}`;
		tools.push(tool);
		integrations.push(integration);
		registry.registerIntegration({ id: integration, defaultClass: "unknown", tools: [tool], activation: "Fixture integration." });
		registry.registerTool({ id: tool, integrationId: integration, defaultClass: "unknown", activation: "Fixture tool." });
	}
	const grant: WorkerGrant = {
		grantId: "grant:fixture",
		parentSessionId: "session:parent",
		workerId: "worker:fixture",
		runId: "run:fixture",
		taskId: "task:fixture",
		repoId: "repo:fixture",
		capabilities: [],
		tools,
		integrations,
		policyVersion: 1,
		duration: "session",
	};
	const input: WorkerBriefInput = {
		task: "large catalog fixture",
		launch: {
			parentSessionId: "session:parent",
			workerId: "worker:fixture",
			runId: "run:fixture",
			taskId: "task:fixture",
			repoId: "repo:fixture",
		},
		artifactScope: ["."],
		roleId: "coder",
		roleOperationCeiling: "ordinary",
		mode: "implement",
		catalog: registry.snapshot(),
		grant,
		eligibleSkills: [],
		inputs: {},
		completionCriteria: ["Done."],
		verificationCriteria: ["Verified."],
	};
	const brief = buildWorkerBrief(input);
	assert.deepEqual(brief.grantedTools, tools);
	assert.deepEqual(brief.grantedIntegrations, integrations);
	assert.throws(
		() => buildWorkerBrief({ ...input, grant: { ...grant, tools: [...tools, "not-registered"] } }),
		/absent from the catalog/i,
	);
});
