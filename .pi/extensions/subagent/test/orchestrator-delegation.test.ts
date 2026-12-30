import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
	createSubagentExtension,
	getRoleBaselineSkills,
	type RunRecord,
} from "../../subagent/index.ts";
import { createFakeRpcSpawner } from "./rpc-harness.ts";
import { waitFor, withTempAgentDir } from "./helpers.ts";
import {
	applySubagentPatches,
	classifyCommitOrPrCommand,
	detectAnyCommitOrPrCommand,
	isChainedCommitWithNonReadOnlySegment,
	classifyTurn,
	clearDirtyState,
	countChangedLines,
	createDelegationState,
	DEFAULT_DELEGATION_CONFIG,
	DEFAULT_ROLES,
	DELEGATION_CONFIG_BASENAME,
	DELEGATION_CONFIG_ENV,
	DELEGATION_ENV,
	DELEGATION_MODES,
	DELEGATION_SECTION,
	DEPRECATED_AUTONOMOUS_FRONTIER_WARNING,
	evaluateCompletionGate,
	evaluateDiscovery,
	evaluateParentWrite,
	evaluateReviewDuplication,
	evaluateSubagentCall,
	evaluateSubagentResume,
	explainReadOnlyBashBlock,
	explainWorkerReadOnlyBashBlock,
	extractEditInfo,
	extractLeadingCdTarget,
	formatAdaptiveDelegationSection,
	formatCompactSkillsForPrompt,
	formatDelegationSection,
	formatDelegationStatus,
	formatReviewEvidenceBundle,
	formatTurnDirective,
	MAX_ADAPTIVE_DELEGATION_SECTION_CHARS,
	MAX_DELEGATION_STATUS_CHARS,
	REVIEW_EVIDENCE_HEADER,
	isCommitOrPrCommand,
	isDocOnlyFile,
	isIgnoredArtifactPath,
	isReadOnlyBashAllowed,
	isReviewFile,
	isReviewInspectionBashCommand,
	isTestOnlyFilePath,
	isSubagentArtifactRead,
	isVerifyCommand,
	MAIN_REVIEW_VERDICTS,
	readDelegationConfig,
	reclassifyTurn,
	RECORD_REVIEW_TOOL,
	recordChildSettled,
	recordFileMutation,
	recordFileMutations,
	recordMainModelReview,
	recordPassedCommand,
	recordPendingReviewDispatch,
	recordReviewInspection,
	recordRunStarted,
	recordRunsSnapshot,
	recordSteer,
	resetTurnState,
	resolveSteerRunId,
	runGitCheckIgnoreBatch,
	runGitTrackedBatch,
	type DelegationConfig,
	type TurnMode,
} from "../../orchestrator/delegation.ts";
import { DEFAULT_GATE_CONFIG, readGateConfig } from "../../orchestrator/config.ts";
import { ORCHESTRATION_EVENTS } from "../../orchestrator/events.ts";
import orchestratorExtension from "../../orchestrator/index.ts";
import { CONTEXT_DELTA_MESSAGE_TYPE, type ContextDelta } from "../../orchestrator/context-delta.ts";
import { createFakeHost, type FakeHost } from "./fake-pi.ts";
import { withEnv } from "./helpers.ts";

async function withTempDir<T>(
	fn: (dir: string) => Promise<T>,
	options: { delegationEnv?: string | undefined } = { delegationEnv: "enforce" },
): Promise<T> {
	const dir = await mkdtemp(path.join(tmpdir(), "orchestrator-delegation-test-"));
	try {
		return await withEnv(
			{
				PI_CODING_AGENT_DIR: path.join(dir, ".test-agent-dir"),
				[DELEGATION_CONFIG_ENV]: undefined,
				[DELEGATION_ENV]: options.delegationEnv,
			},
			() => fn(dir),
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

function enforceConfig(overrides: Partial<DelegationConfig> = {}): DelegationConfig {
	return { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce", ...overrides };
}

/** Pin the pre-R1 hard-deny-on-first-offense behavior for tests whose subject
 *  is not the soft-first path (state persistence, steer lineage, path
 *  resolution, tool hiding): they keep exercising the deny branch as before. */
async function pinHardFirstOffense(cwd: string): Promise<void> {
	await mkdir(path.join(cwd, ".pi"), { recursive: true });
	await writeFile(
		path.join(cwd, ".pi", "orchestrator.json"),
		JSON.stringify({ version: 1, delegation: { softFirstOffense: false } }),
	);
}

async function startOrchestrator(
	cwd: string,
	options: {
		role?: "parent" | "worker";
		trusted?: boolean;
		model?: { provider: string; id: string };
		modelRegistry?: Record<string, unknown>;
		exec?: (command: string, args: string[], opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
		branch?: Record<string, unknown>[];
	} = {},
): Promise<FakeHost> {
	const branch = options.branch ?? [];
	const host = createFakeHost({
		sessionId: "delegation-test",
		cwd,
		trusted: options.trusted ?? true,
		model: options.model ?? { provider: "example-anthropic", id: "frontier-model" },
		modelRegistry: options.modelRegistry,
		exec: options.exec as never,
		branch,
	});
	const origAppend = host.pi.appendEntry.bind(host.pi);
	host.pi.appendEntry = (customType: string, data?: unknown) => {
		origAppend(customType, data);
		branch.push({ type: "custom", id: `e-${branch.length}`, customType, data });
	};
	orchestratorExtension(host.pi, { role: options.role ?? "parent" });
	await host.fire("session_start", {});
	return host;
}

async function runPrompt(host: FakeHost, prompt: string, sections: Record<string, string> = {}) {
	await host.fire("input", { text: prompt, source: "interactive" });
	const event = {
		type: "before_agent_start",
		messageType: "user",
		prompt,
		systemPrompt: "base system prompt",
		systemPromptOptions: { sections },
	};
	const res = await host.fire("before_agent_start", event);
	await host.fire("turn_start", { turnIndex: 0 });
	return { event, res, sections };
}

function lastModeDelivery(host: FakeHost) {
	const delivery = host.messages.flatMap((entry) => {
		if (entry.message.customType !== CONTEXT_DELTA_MESSAGE_TYPE) return [];
		const delta = (entry.message.details as { delta?: ContextDelta } | undefined)?.delta;
		return delta?.kind === "mode" ? [{ entry, delta }] : [];
	}).at(-1);
	assert.ok(delivery, "expected a mode context delta");
	return { ...delivery, payload: delivery.delta.payload as { section: string | null; directive: string | null } };
}

/**
 * Model `ExtensionRunner.emitBoundary` composition across multiple
 * `agent_before_settle` handlers (`entries` compose, `continue` is last-defined).
 */
async function fireBoundary(
	host: FakeHost,
	baseEvent: Record<string, unknown> = { entries: [], continue: false, outcome: "completed" },
): Promise<{ entries: unknown[]; continue: boolean }> {
	const handlers = host.handlers.get("agent_before_settle") ?? [];
	let entries: unknown[] = Array.isArray(baseEvent.entries) ? [...baseEvent.entries] : [];
	let shouldContinue = Boolean(baseEvent.continue);
	for (const handler of handlers) {
		const res = (await handler({ ...baseEvent, entries, continue: shouldContinue }, host.ctx)) as
			| { entries?: unknown[]; continue?: boolean }
			| undefined;
		if (res?.entries !== undefined) entries = res.entries;
		if (res?.continue !== undefined) shouldContinue = res.continue;
	}
	return { entries, continue: shouldContinue };
}

// --- 1. Config loading & precedence ----------------------------------------

function assertDefaultRoleRouting(roles: DelegationConfig["roles"], source: string) {
	const thinking = {
		explore: "medium",
		research: "low",
		oracle: "high",
		coder: "high",
		reviewer: "high",
		"security-reviewer": "medium",
	};
	assert.deepEqual(Object.keys(roles).sort(), Object.keys(thinking).sort(), source);
	for (const [name, level] of Object.entries(thinking)) {
		const role = roles[name];
		const label = `${source}: ${name}`;
		assert.equal(role.inheritModel, true, label);
		assert.equal(role.provider, undefined, label);
		assert.equal(role.model, undefined, label);
		assert.equal(role.thinking, level, label);
		assert.deepEqual(role.tools, name === "coder" ? undefined : ["read", "grep", "find", "ls", "bash"], label);
	}
}

test("readDelegationConfig uses warn default and merges global, trusted project, and env layers", async () => {
	await withTempDir(async (root) => {
		const agentDir = path.join(root, "agent");
		const projectDir = path.join(root, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(path.join(projectDir, ".pi"), { recursive: true });

		assert.deepEqual(DELEGATION_MODES, ["enforce", "warn", "off"]);

		// Defaults only
		const baseline = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.equal(baseline.config.mode, "warn");
		assert.equal(baseline.warnings.length, 0);
		assertDefaultRoleRouting(baseline.config.roles, "built-in defaults");
		for (const [name, role] of Object.entries(baseline.config.roles)) {
			assert.equal(role.configuredByUser, false, name);
		}

		// Global config overrides mode + customizes coder role
		await writeFile(
			path.join(agentDir, DELEGATION_CONFIG_BASENAME),
			JSON.stringify({
				mode: "warn",
				maxEditLines: 30,
				roles: {
					coder: { provider: "example-anthropic", model: "sonnet-model", thinking: "medium" },
				},
			}),
		);
		const withGlobal = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.equal(withGlobal.config.mode, "warn");
		assert.equal(withGlobal.config.maxEditLines, 30);
		assert.equal(withGlobal.config.roles.coder?.provider, "example-anthropic");
		assert.equal(withGlobal.config.roles.coder?.model, "sonnet-model");
		assert.equal(withGlobal.config.roles.coder?.configuredByUser, true);
		assert.equal(withGlobal.config.roles.coder?.inheritModel, false);
		// Unmodified built-in role remains configuredByUser: false
		assert.equal(withGlobal.config.roles.explore?.configuredByUser, false);

		// Project config ignored when untrusted
		await writeFile(
			path.join(projectDir, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				delegation: {
					mode: "off",
					maxEditLines: 99,
					roles: {
						coder: { inheritModel: true },
					},
				},
			}),
		);
		const untrusted = readDelegationConfig(projectDir, { trusted: false, agentDir, env: {} });
		assert.equal(untrusted.config.mode, "warn");
		assert.equal(untrusted.config.maxEditLines, 30);
		assert.equal(untrusted.config.roles.coder?.inheritModel, false);

		// Project config applied when trusted
		const trusted = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.equal(trusted.config.mode, "off");
		assert.equal(trusted.config.maxEditLines, 99);
		assert.equal(trusted.config.roles.coder?.inheritModel, true);
		assert.equal(trusted.config.roles.coder?.configuredByUser, true);
		assert.equal(trusted.config.roles.coder?.provider, undefined);
		assert.equal(trusted.config.roles.coder?.model, undefined);

		// Env override wins over project & global
		const envOverridden = readDelegationConfig(projectDir, {
			trusted: true,
			agentDir,
			env: { [DELEGATION_ENV]: "enforce" },
		});
		assert.equal(envOverridden.config.mode, "enforce");
	});
});

test("readDelegationConfig supports explicit config path env and survives malformed JSON", async () => {
	await withTempDir(async (root) => {
		const agentDir = path.join(root, "agent");
		const projectDir = path.join(root, "project");
		const customPath = path.join(root, "custom-delegation.json");
		await mkdir(agentDir, { recursive: true });
		await mkdir(path.join(projectDir, ".pi"), { recursive: true });

		await writeFile(customPath, "{ broken json");
		await writeFile(path.join(projectDir, ".pi", "orchestrator.json"), "{ also broken");

		const res = readDelegationConfig(projectDir, {
			trusted: true,
			agentDir,
			env: { [DELEGATION_CONFIG_ENV]: customPath },
		});
		assert.equal(res.config.mode, "warn");
		assert.ok(res.warnings.length >= 2, "collects warnings for both malformed files");
	});
});

test("W7-R1 malformed and unreadable delegation layers keep contents, paths, and parser details private", async () => {
	await withTempDir(async (root) => {
		const completeMarker = "INERT_7F3A";
		const partialMarker = "PARTIAL_9C2D";
		const agentDir = path.join(root, `agent-${completeMarker}`);
		const projectDir = path.join(root, `project-${partialMarker}`);
		await mkdir(agentDir, { recursive: true });
		await mkdir(path.join(projectDir, ".pi"), { recursive: true });

		await writeFile(
			path.join(agentDir, DELEGATION_CONFIG_BASENAME),
			`{"mode":"warn","probe":${completeMarker}}`,
			"utf8",
		);
		await writeFile(
			path.join(projectDir, ".pi", "orchestrator.json"),
			`{"version":1,"delegation":{"mode":${partialMarker}}}`,
			"utf8",
		);

		const malformed = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.equal(malformed.config.mode, "warn");
		assert.equal(malformed.warnings.length, 2);
		assert.match(malformed.warnings[0] ?? "", /global orchestrator-delegation\.json/);
		assert.match(malformed.warnings[0] ?? "", /invalid JSON/);
		assert.match(malformed.warnings[1] ?? "", /project \.pi\/orchestrator\.json/);
		assert.match(malformed.warnings[1] ?? "", /invalid JSON/);
		const malformedText = malformed.warnings.join("\n");
		for (const exposed of [
			completeMarker,
			partialMarker,
			"INERT_7F",
			"PARTIAL_9C",
			root,
			agentDir,
			projectDir,
			"Unexpected token",
			"position",
			"line 1",
		]) {
			assert.equal(malformedText.includes(exposed), false, `warning must not expose ${exposed}`);
		}

		// A valid global layer survives a malformed trusted project layer.
		await writeFile(
			path.join(agentDir, DELEGATION_CONFIG_BASENAME),
			JSON.stringify({ maxEditLines: 17 }),
			"utf8",
		);
		const preserved = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.equal(preserved.config.maxEditLines, 17);
		assert.match(preserved.warnings.join(" "), /project \.pi\/orchestrator\.json.*invalid JSON/);
		assert.equal(preserved.warnings.join("\n").includes(partialMarker), false);

		// An untrusted project malformed file is never read or warned about.
		const untrusted = readDelegationConfig(projectDir, { trusted: false, agentDir, env: {} });
		assert.equal(untrusted.config.maxEditLines, 17);
		assert.deepEqual(untrusted.warnings, []);

		// A valid trusted project layer still applies after the malformed one is fixed.
		await writeFile(
			path.join(projectDir, ".pi", "orchestrator.json"),
			JSON.stringify({ version: 1, delegation: { maxEditLines: 23 } }),
			"utf8",
		);
		const validProject = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.equal(validProject.config.maxEditLines, 23);
		assert.deepEqual(validProject.warnings, []);

		// Explicit malformed env override with markers in both path and contents.
		const customDir = path.join(root, `custom-${completeMarker}`);
		const customPath = path.join(customDir, `delegation-${partialMarker}.json`);
		await mkdir(customDir, { recursive: true });
		await writeFile(customPath, `{"maxEditLines":11,"probe":${completeMarker}}`, "utf8");
		const explicitBad = readDelegationConfig(projectDir, {
			trusted: false,
			agentDir,
			env: { [DELEGATION_CONFIG_ENV]: customPath },
		});
		const explicitText = explicitBad.warnings.join("\n");
		assert.match(explicitText, /global delegation config \(PI_ORCHESTRATOR_DELEGATION_CONFIG\)/);
		assert.match(explicitText, /invalid JSON/);
		for (const exposed of [completeMarker, partialMarker, "INERT_7F", "PARTIAL_9C", customPath, customDir, root]) {
			assert.equal(explicitText.includes(exposed), false, `explicit warning must not expose ${exposed}`);
		}

		// Controlled read error: a directory at the explicit override path.
		const unreadablePath = path.join(customDir, `unreadable-${completeMarker}`);
		await mkdir(unreadablePath, { recursive: true });
		const unreadable = readDelegationConfig(projectDir, {
			trusted: false,
			agentDir,
			env: { [DELEGATION_CONFIG_ENV]: unreadablePath },
		});
		const unreadableText = unreadable.warnings.join("\n");
		assert.match(unreadableText, /PI_ORCHESTRATOR_DELEGATION_CONFIG/);
		assert.match(unreadableText, /unreadable file/);
		for (const exposed of [completeMarker, "INERT_7F", unreadablePath, customDir, root, "EISDIR", "illegal operation"]) {
			assert.equal(unreadableText.includes(exposed), false, `read-error warning must not expose ${exposed}`);
		}

		// Trusted project read error preserves valid global values and leaks nothing.
		const readErrorProject = path.join(root, `project-read-error-${completeMarker}`);
		await mkdir(path.join(readErrorProject, ".pi", "orchestrator.json"), { recursive: true });
		const projectUnreadable = readDelegationConfig(readErrorProject, { trusted: true, agentDir, env: {} });
		assert.equal(projectUnreadable.config.maxEditLines, 17);
		assert.match(projectUnreadable.warnings.join(" "), /project \.pi\/orchestrator\.json.*unreadable file/);
		assert.equal(projectUnreadable.warnings.join("\n").includes(completeMarker), false);

		// Missing optional files stay silent; a missing explicit override stays actionable.
		const emptyAgent = path.join(root, "empty-agent");
		const emptyProject = path.join(root, "empty-project");
		await mkdir(emptyAgent, { recursive: true });
		await mkdir(emptyProject, { recursive: true });
		assert.deepEqual(readDelegationConfig(emptyProject, { trusted: true, agentDir: emptyAgent, env: {} }).warnings, []);
		const missingPath = path.join(customDir, `missing-${completeMarker}.json`);
		const missing = readDelegationConfig(emptyProject, {
			trusted: true,
			agentDir: emptyAgent,
			env: { [DELEGATION_CONFIG_ENV]: missingPath },
		});
		const missingText = missing.warnings.join("\n");
		assert.match(missingText, /PI_ORCHESTRATOR_DELEGATION_CONFIG/);
		assert.match(missingText, /missing file/);
		assert.equal(missingText.includes(completeMarker), false);
	});
});

test("W7-R1 config reload notifications keep malformed markers private and deduplicate repeated reloads", async () => {
	await withTempDir(async (root) => {
		const completeMarker = "INERT_7F3A";
		const partialMarker = "PARTIAL_9C2D";
		const agentDir = path.join(root, ".test-agent-dir");
		const projectDir = path.join(root, `project-${completeMarker}`);
		await mkdir(agentDir, { recursive: true });
		await mkdir(path.join(projectDir, ".pi"), { recursive: true });
		await writeFile(
			path.join(agentDir, "orchestrator-delegation.json"),
			`{"mode":"warn","probe":${completeMarker}}`,
			"utf8",
		);
		await writeFile(
			path.join(projectDir, ".pi", "orchestrator.json"),
			`{"version":1,"delegation":{"mode":${partialMarker}}}`,
			"utf8",
		);

		const host = await startOrchestrator(projectDir);
		const configWarnings = () =>
			host.notifications.filter((n) => n.type === "warning" && /(Failed to read|invalid JSON|unreadable file)/i.test(n.message));
		assert.equal(configWarnings().length, 2);
		assert.match(configWarnings()[0]!.message, /global orchestrator-delegation\.json/);
		assert.match(configWarnings()[1]!.message, /project \.pi\/orchestrator\.json/);
		const initialText = host.notifications.map((n) => n.message).join("\n");
		for (const exposed of [completeMarker, partialMarker, "INERT_7F", "PARTIAL_9C", root, projectDir]) {
			assert.equal(initialText.includes(exposed), false, `notification must not expose ${exposed}`);
		}

		await host.runCommand("delegation");
		await host.runCommand("delegation");
		assert.equal(configWarnings().length, 2, "repeated reloads deduplicate identical config warnings");
		assert.equal(host.notifications.map((n) => n.message).join("\n").includes(completeMarker), false);
		assert.equal(host.notifications.map((n) => n.message).join("\n").includes(partialMarker), false);
	});
});

test("readDelegationConfig layers the roundtrip-reduction knobs (softFirstOffense, maxEditedFilesPerTurn, discoveryReclassifyRefill); `block` is NOT a delegation key — the gate config's top-level block is the single effective path (ticket 08 / F4)", async () => {
	await withTempDir(async (root) => {
		const agentDir = path.join(root, "agent");
		const projectDir = path.join(root, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(path.join(projectDir, ".pi"), { recursive: true });

		// Defaults: ticket 02 flipped softFirstOffense to true (spec R1), ticket 03
		// raised maxEditedFilesPerTurn to 2 (spec R2), ticket 04 flipped
		// discoveryReclassifyRefill to true (spec R3); the default setup warns about
		// nothing and the delegation config no longer carries a `block` key (F4).
		const baseline = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.equal(baseline.config.softFirstOffense, true);
		assert.equal(baseline.config.discoveryReclassifyRefill, true);
		assert.equal(baseline.config.maxEditedFilesPerTurn, 3);
		assert.equal("block" in baseline.config, false, "the delegation config has no block key (F4)");
		assert.deepEqual(baseline.warnings, []);
		// The gate config owns the effective block.waitForSubagents (spec R4,
		// default true); it reads the same project file's top-level block.
		assert.equal(readGateConfig(projectDir).config.block.waitForSubagents, true);
		assert.equal(DEFAULT_GATE_CONFIG.block.waitForSubagents, true);

		// Global layer: the whole file is the delegation layer, so the new keys
		// are flat. A `block` in a delegation layer is inert and now rejected with
		// a warning instead of silently accepted.
		await writeFile(
			path.join(agentDir, DELEGATION_CONFIG_BASENAME),
			JSON.stringify({
				softFirstOffense: true,
				discoveryReclassifyRefill: true,
				maxEditedFilesPerTurn: 3,
				block: { waitForSubagents: true },
			}),
		);
		const withGlobal = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.equal(withGlobal.config.softFirstOffense, true);
		assert.equal(withGlobal.config.discoveryReclassifyRefill, true);
		assert.equal(withGlobal.config.maxEditedFilesPerTurn, 3);
		assert.equal("block" in withGlobal.config, false, "a block in the global delegation layer is not merged");
		assert.match(withGlobal.warnings.join(" "), /block is not a delegation key/);

		// Project layer: `delegation` section for the delegation keys; the project
		// file's top-level `block` belongs to the gate config, not to readDelegationConfig.
		await writeFile(
			path.join(projectDir, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				delegation: { softFirstOffense: false, maxEditedFilesPerTurn: 2, block: { waitForSubagents: false } },
				block: { waitForSubagents: false },
			}),
		);
		const untrusted = readDelegationConfig(projectDir, { trusted: false, agentDir, env: {} });
		assert.equal(untrusted.config.softFirstOffense, true, "untrusted project layer is ignored");
		assert.equal("block" in untrusted.config, false);

		const trusted = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.equal(trusted.config.softFirstOffense, false, "project wins over global");
		assert.equal(trusted.config.maxEditedFilesPerTurn, 2, "project wins over global");
		assert.equal(trusted.config.discoveryReclassifyRefill, true, "global fills the gaps");
		assert.equal("block" in trusted.config, false, "top-level project block is not merged into the delegation config (F4)");
		assert.match(
			trusted.warnings.join(" "),
			/delegation\.block|block is not a delegation key/,
			"a block under the delegation section warns as inert",
		);
		// ...while the gate config picks the same file's top-level block up (project wins).
		assert.equal(
			readGateConfig(projectDir).config.block.waitForSubagents,
			false,
			"the project top-level block is the gate config's effective path",
		);

		// Env override still lands last (mode).
		const envOverridden = readDelegationConfig(projectDir, {
			trusted: true,
			agentDir,
			env: { [DELEGATION_ENV]: "off" },
		});
		assert.equal(envOverridden.config.mode, "off");
		assert.equal(envOverridden.config.softFirstOffense, false, "env layer does not touch the new keys");
	});
});

test("readDelegationConfig warns (never throws) on invalid roundtrip-reduction knob values; an inert delegation-side `block` is rejected with a warning (ticket 08 / F4)", async () => {
	await withTempDir(async (root) => {
		const agentDir = path.join(root, "agent");
		const projectDir = path.join(root, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(path.join(projectDir, ".pi"), { recursive: true });

		await writeFile(
			path.join(projectDir, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				delegation: {
					softFirstOffense: "yes",
					discoveryReclassifyRefill: 1,
					maxEditedFilesPerTurn: 0,
					block: { waitForSubagents: "yes" },
				},
				block: { waitForSubagents: "yes" },
			}),
		);
		const res = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.equal(res.config.softFirstOffense, true, "invalid value falls back to the (now soft) default");
		assert.equal(res.config.discoveryReclassifyRefill, true, "invalid value falls back to the (now refilling) default");
		assert.equal(res.config.maxEditedFilesPerTurn, 3, "invalid value falls back to the default");
		assert.equal("block" in res.config, false, "no block key on the delegation config (F4)");
		const joined = res.warnings.join(" ");
		assert.match(joined, /softFirstOffense must be a boolean/);
		assert.match(joined, /discoveryReclassifyRefill must be a boolean/);
		assert.match(joined, /maxEditedFilesPerTurn must be a positive integer/);
		assert.match(joined, /block is not a delegation key/, "a block under delegation warns as inert, not as a value error");
		assert.doesNotMatch(joined, /block\.waitForSubagents must be a boolean/, "the top-level block is the gate's key, not read here");
		// The gate config reads the same top-level block and applies its own validation.
		const gate = readGateConfig(projectDir);
		assert.equal(gate.config.block.waitForSubagents, true, "invalid gate block value falls back to the R4 default true");
		assert.match(gate.warning ?? "", /block\.waitForSubagents must be a boolean/);

		// The same invalid values in the global layer warn the same way.
		await rm(path.join(projectDir, ".pi", "orchestrator.json"));
		await writeFile(
			path.join(agentDir, DELEGATION_CONFIG_BASENAME),
			JSON.stringify({ softFirstOffense: 1, block: { waitForSubagents: null } }),
		);
		const globalInvalid = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.equal(globalInvalid.config.softFirstOffense, true, "invalid value falls back to the (now soft) default");
		assert.equal("block" in globalInvalid.config, false);
		assert.match(globalInvalid.warnings.join(" "), /softFirstOffense must be a boolean/);
		assert.match(globalInvalid.warnings.join(" "), /block is not a delegation key/);
	});
});

// --- 2. Turn classifier ----------------------------------------------------

test("classifyTurn classifies all 6 modes, strips !direct, and detects model mentions", () => {
	const cfg = DEFAULT_DELEGATION_CONFIG;

	const sec = classifyTurn("Audit this auth flow for XSS and SQL injection vulnerabilities", cfg);
	assert.equal(sec.turnMode, "security");
	assert.equal(sec.discoveryBudget, 4);
	assert.equal(sec.directBypass, false);

	const rev = classifyTurn("Review the PR diff on this branch", cfg);
	assert.equal(rev.turnMode, "review");
	assert.equal(rev.discoveryBudget, 8);

	const dbg = classifyTurn("Debug why the checkout test fails with a stack trace", cfg);
	assert.equal(dbg.turnMode, "debug");
	assert.equal(dbg.discoveryBudget, 8);

	const qf = classifyTurn("Quick fix: fix typo in the header comment", cfg);
	assert.equal(qf.turnMode, "quick-fix");
	assert.equal(qf.discoveryBudget, 6);

	const qa = classifyTurn("Where is registerDelegationRuntime called and how does it work?", cfg);
	assert.equal(qa.turnMode, "qa");
	assert.equal(qa.discoveryBudget, 12);

	const impl = classifyTurn("Implement role-based routing in the orchestrator", cfg);
	assert.equal(impl.turnMode, "implement");
	assert.equal(impl.discoveryBudget, 6);

	// !direct prefix (case-insensitive, trimmed)
	const direct = classifyTurn("   !DIRECT  How does the gate handle retries using opus? ", cfg);
	assert.equal(direct.directBypass, true);
	assert.equal(direct.turnMode, "qa");
	assert.equal(direct.promptHasModelMention, true);

	// "!directly" must NOT trigger bypass
	const notDirect = classifyTurn("!directly implement feature", cfg);
	assert.equal(notDirect.directBypass, false);
});

test("classifyTurn: unregistered terms do not trigger mention detection", () => {
	const cfg = DEFAULT_DELEGATION_CONFIG;

	// Retained terms still trigger detection.
	const opus = classifyTurn("Use opus for this review", cfg);
	assert.equal(opus.promptHasModelMention, true, "opus should still trigger");

	const claude = classifyTurn("Ask claude to review this", cfg);
	assert.equal(claude.promptHasModelMention, true, "claude should still trigger");

	const gpt = classifyTurn("Use gpt-4 for this task", cfg);
	assert.equal(gpt.promptHasModelMention, true, "gpt should still trigger");

	// Unregistered terms must NOT trigger detection.
	// Note: avoid using the words "model" or "provider" in test strings
	// since those are retained patterns.
	const example = classifyTurn("Use example for this task", cfg);
	assert.equal(example.promptHasModelMention, false, "example should NOT trigger");

	const alternate = classifyTurn("Route to alternate for this", cfg);
	assert.equal(alternate.promptHasModelMention, false, "alternate should NOT trigger");

	const coding = classifyTurn("Use coding for this task", cfg);
	assert.equal(coding.promptHasModelMention, false, "coding should NOT trigger");

	const namespace = classifyTurn("Select namespace variant for this", cfg);
	assert.equal(namespace.promptHasModelMention, false, "namespace alone should NOT trigger");
});

// --- 3. Discovery budget enforcement ---------------------------------------

test("discovery budget enforces per-mode caps with a per-turn soft first offense (R1), respects warn/off/!direct, and resets on next prompt", async () => {
	await withTempDir(async (cwd) => {
		const host = await startOrchestrator(cwd);

		// Security mode cap = 4: the first overflow warns and proceeds, the second blocks
		await runPrompt(host, "Check for security vulnerabilities in auth");
		assert.equal(await host.fire("tool_call", { toolName: "read", input: { path: "a.ts" } }), undefined);
		assert.equal(await host.fire("tool_call", { toolName: "grep", input: { pattern: "token" } }), undefined);
		assert.equal(await host.fire("tool_call", { toolName: "read", input: { path: "a2.ts" } }), undefined);
		assert.equal(await host.fire("tool_call", { toolName: "grep", input: { pattern: "token2" } }), undefined);
		const fifth = await host.fire("tool_call", { toolName: "find", input: { pattern: "*.ts" } });
		assert.equal(fifth, undefined, "first budget overflow in the turn is soft-allowed (R1)");
		assert.ok(
			host.notifications.some(
				(n) => n.type === "warning" && /Discovery budget exceeded/.test(n.message) && /explore/i.test(n.message),
			),
			"the steering warning names the explore role",
		);
		const sixth = (await host.fire("tool_call", { toolName: "ls", input: { path: "." } })) as
			| { block?: boolean; reason?: string }
			| undefined;
		assert.equal(sixth?.block, true, "second overflow in the same turn hard-denies");
		assert.match(sixth?.reason ?? "", /explore/i);

		// New prompt resets discovery counter AND the warn-once state (QA mode cap = 12)
		await runPrompt(host, "How does auth work in this codebase?");
		for (let i = 0; i < 12; i += 1) {
			assert.equal(await host.fire("tool_call", { toolName: "ls", input: { path: "." } }), undefined);
		}
		const thirteenth = await host.fire("tool_call", { toolName: "read", input: { path: "b.ts" } });
		assert.equal(thirteenth, undefined, "the new turn warns again on its first overflow");
		const fourteenth = (await host.fire("tool_call", { toolName: "read", input: { path: "c.ts" } })) as
			| { block?: boolean }
			| undefined;
		assert.equal(fourteenth?.block, true);

		// !direct bypasses discovery cap
		await runPrompt(host, "!direct Check for security vulnerabilities");
		for (let i = 0; i < 6; i += 1) {
			assert.equal(await host.fire("tool_call", { toolName: "read", input: { path: `f${i}.ts` } }), undefined);
		}

		// warn mode notifies instead of blocking (no warn-once outside enforce)
		await host.runCommand("delegation", "warn");
		await runPrompt(host, "Audit security");
		for (let i = 1; i <= 4; i += 1) {
			assert.equal(await host.fire("tool_call", { toolName: "read", input: { path: `${i}.ts` } }), undefined);
		}
		const warned = await host.fire("tool_call", { toolName: "read", input: { path: "5.ts" } });
		assert.equal(warned, undefined);
		assert.ok(host.notifications.some((n) => n.type === "warning" && /Discovery budget/i.test(n.message)));
		const warnedAgain = await host.fire("tool_call", { toolName: "read", input: { path: "6.ts" } });
		assert.equal(warnedAgain, undefined, "warn mode never blocks");
		assert.ok(
			host.notifications.filter((n) => n.type === "warning" && /Discovery budget/i.test(n.message)).length >= 2,
			"warn mode notifies on every overflow, not once",
		);

		// off mode neither blocks nor warns
		host.notifications.length = 0;
		await host.runCommand("delegation", "off");
		await runPrompt(host, "Audit security");
		for (let i = 0; i < 4; i += 1) {
			assert.equal(await host.fire("tool_call", { toolName: "read", input: { path: `o${i}.ts` } }), undefined);
		}
		assert.equal(host.notifications.length, 0);
	});
});

// --- 4. Parent write caps & steer-to-unlock --------------------------------

test("countChangedLines trims identical leading and trailing context lines", () => {
	const prefix = Array.from({ length: 15 }, (_, i) => `const pre${i} = ${i};`).join("\n");
	const suffix = Array.from({ length: 15 }, (_, i) => `const post${i} = ${i};`).join("\n");
	const oldText = `${prefix}\nconst x = 1;\nconst y = 2;\n${suffix}`;
	const newText = `${prefix}\nconst x = 10;\nconst y = 20;\n${suffix}`;
	assert.equal(countChangedLines(oldText, newText), 2);

	const info = extractEditInfo("edit", { path: "src/a.ts", edits: [{ oldText, newText }] });
	assert.equal(info.changedLines, 2);

	const legacyInfo = extractEditInfo("edit", { path: "src/a.ts", old_str: "a\nb", new_str: "a\nb\nc" });
	assert.equal(legacyInfo.changedLines, 1);
});

test("parent write caps: R1 soft first offense per rule per turn, then hard deny; 2 steers still unlock editing", async () => {
	await withTempDir(async (cwd) => {
		const host = await startOrchestrator(cwd);
		await runPrompt(host, "Implement a fix");

		// small new-file write is allowed within cap (1 file, 1 line)
		let writeRes = await host.fire("tool_call", {
			toolName: "write",
			input: { path: "src/new.ts", content: "export const x = 1;\n" },
		});
		assert.equal(writeRes, undefined, "small new-file write is allowed");
		assert.equal(host.notifications.length, 0);

		// unread edit: first warns + proceeds, second hard-denies
		let unreadRes = await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/a.ts", oldText: "a", newText: "b" },
		});
		assert.equal(unreadRes, undefined);
		assert.ok(host.notifications.some((n) => /unread/i.test(n.message)));
		host.notifications.length = 0;
		unreadRes = (await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/other.ts", oldText: "a", newText: "b" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(unreadRes?.block, true);
		assert.match(unreadRes?.reason ?? "", /unread/i);

		// Read src/a.ts and src/b.ts
		await host.fire("tool_call", { toolName: "read", input: { path: "src/a.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/a.ts" }, isError: false, content: [] });
		await host.fire("tool_call", { toolName: "read", input: { path: "src/b.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/b.ts" }, isError: false, content: [] });

		// 2-line change inside a 30-line context block ALLOWED without a warning
		// (changed-line trimming counts 2, not 32; the turn's line total is still low)
		const ctxPre = Array.from({ length: 15 }, (_, i) => `ctx pre ${i}`).join("\n");
		const ctxPost = Array.from({ length: 15 }, (_, i) => `ctx post ${i}`).join("\n");
		const smallEdit = await host.fire("tool_call", {
			toolName: "edit",
			input: {
				path: "src/a.ts",
				edits: [{ oldText: `${ctxPre}\na\nb\n${ctxPost}`, newText: `${ctxPre}\na1\nb1\n${ctxPost}` }],
			},
		});
		assert.equal(smallEdit, undefined);
		assert.equal(host.notifications.length, 0, "within caps: no warning");

		// >60 changed lines in one edit: first warns + proceeds, second hard-denies
		const bigOld = Array.from({ length: 61 }, (_, i) => `old ${i}`).join("\n");
		const bigNew = Array.from({ length: 61 }, (_, i) => `new ${i}`).join("\n");
		const bigEdit = await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/a.ts", oldText: bigOld, newText: bigNew },
		});
		assert.equal(bigEdit, undefined, "first over-line edit is soft-allowed");
		assert.ok(host.notifications.some((n) => /61 lines \(cap: 60\)/.test(n.message)));
		host.notifications.length = 0;
		const bigEdit2 = (await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/b.ts", oldText: bigOld, newText: bigNew },
		})) as { block?: boolean } | undefined;
		assert.equal(bigEdit2?.block, true);
		// F1 (ticket 08): the turn's line total is now over the cap and the
		// edit-lines warn-once is spent, so any further edit hard-denies (coder).
		const overflowEdit = (await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/b.ts", oldText: "x", newText: "y" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(overflowEdit?.block, true, "further overflow of the per-turn line total hard-denies");
		assert.match(overflowEdit?.reason ?? "", /coder/);

		// Next prompt resets the per-turn counters (files AND line total); the
		// file-cap rule then gets its own warn-once in the fresh turn.
		await runPrompt(host, "Implement another fix");
		host.notifications.length = 0;
		// 3 files within the line budget stay in the parent, silently.
		for (const p of ["src/a.ts", "src/b.ts", "src/c.ts"]) {
			await host.fire("tool_call", { toolName: "read", input: { path: p } });
			await host.fire("tool_result", { toolName: "read", input: { path: p }, isError: false, content: [] });
			assert.equal(
				await host.fire("tool_call", { toolName: "edit", input: { path: p, oldText: "x", newText: "y" } }),
				undefined,
			);
		}
		assert.equal(host.notifications.length, 0, "3 files within both budgets: no warning");
		// The 4th distinct file is the file-cap first offense: warns + proceeds (R1), a 5th hard-denies.
		await host.fire("tool_call", { toolName: "read", input: { path: "src/d.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/d.ts" }, isError: false, content: [] });
		await host.fire("tool_call", { toolName: "read", input: { path: "src/e.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/e.ts" }, isError: false, content: [] });
		const fourthFile = await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/d.ts", oldText: "x", newText: "y" },
		});
		assert.equal(fourthFile, undefined, "file-cap first offense warns + proceeds");
		assert.ok(host.notifications.some((n) => /at most 3 file/.test(n.message)));
		host.notifications.length = 0;
		const fifthFile = (await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/e.ts", oldText: "x", newText: "y" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(fifthFile?.block, true);
		assert.match(fifthFile?.reason ?? "", /at most 3 file/);

		// 2 steers for same known run id unlock parent editing for rest of turn
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "run-42",
			status: "running",
			at: Date.now(),
		});
		await host.fire("tool_call", { toolName: "subagent_interrupt", input: { id: "run-42" } });
		await host.fire("tool_call", { toolName: "subagent_resume", input: { id: "run-42", task: "try again" } });
		assert.ok(host.notifications.some((n) => /unlocked/i.test(n.message)));

		const unlockedEdit = await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/b.ts", oldText: "x", newText: "y" },
		});
		assert.equal(unlockedEdit, undefined);
		const unlockedWrite = await host.fire("tool_call", {
			toolName: "write",
			input: { path: "src/new2.ts", content: bigNew },
		});
		assert.equal(unlockedWrite, undefined);
	});
});

// --- 4b. R1: soft first offense per rule per turn (ticket drr/02) ------------

const R1_BIG_OLD = Array.from({ length: 61 }, (_, i) => `old ${i}`).join("\n");
const R1_BIG_NEW = Array.from({ length: 61 }, (_, i) => `new ${i}`).join("\n");

test("R1 pure: evaluateParentWrite allows the first same-rule violation once with a warning, then denies with the same reason; rules are independent; state resets per turn", () => {
	const config = enforceConfig({ softFirstOffense: true });
	assert.equal(config.mode, "enforce");
	assert.equal(DEFAULT_DELEGATION_CONFIG.softFirstOffense, true, "ticket 02 flips the default to soft-first");

	// unread-file rule: warn once, then deny
	let state = createDelegationState();
	let r = evaluateParentWrite(state, config, "edit", { path: "/repo/a.ts", oldText: "a", newText: "b" }, "/repo");
	assert.equal(r.allowed, true);
	assert.match(r.warning ?? "", /unread file/);
	r = evaluateParentWrite(state, config, "edit", { path: "/repo/b.ts", oldText: "a", newText: "b" }, "/repo");
	assert.equal(r.allowed, false);
	assert.match(r.reason ?? "", /unread file/);

	// edit-line cap: warn once, then deny
	state = createDelegationState();
	state.viewedFiles.add("/repo/a.ts");
	state.viewedFiles.add("/repo/b.ts");
	r = evaluateParentWrite(state, config, "edit", { path: "/repo/a.ts", oldText: R1_BIG_OLD, newText: R1_BIG_NEW }, "/repo");
	assert.equal(r.allowed, true);
	assert.match(r.warning ?? "", /61 lines \(cap: 60\)/);
	r = evaluateParentWrite(state, config, "edit", { path: "/repo/b.ts", oldText: R1_BIG_OLD, newText: R1_BIG_NEW }, "/repo");
	assert.equal(r.allowed, false);
	assert.match(r.reason ?? "", /61 lines \(cap: 60\)/);

	// edit-file cap (default maxEditedFilesPerTurn = 3): 3 files allowed
	// silently, the 4th warns once (R1), the 5th denies
	state = createDelegationState();
	for (const p of ["/repo/a.ts", "/repo/b.ts", "/repo/c.ts", "/repo/d.ts", "/repo/e.ts"]) state.viewedFiles.add(p);
	assert.equal(evaluateParentWrite(state, config, "edit", { path: "/repo/a.ts", oldText: "a", newText: "b" }, "/repo").warning, undefined);
	assert.equal(evaluateParentWrite(state, config, "edit", { path: "/repo/b.ts", oldText: "x", newText: "y" }, "/repo").warning, undefined);
	assert.equal(evaluateParentWrite(state, config, "edit", { path: "/repo/c.ts", oldText: "x", newText: "y" }, "/repo").warning, undefined);
	r = evaluateParentWrite(state, config, "edit", { path: "/repo/d.ts", oldText: "x", newText: "y" }, "/repo");
	assert.equal(r.allowed, true);
	assert.match(r.warning ?? "", /at most 3 file/);
	r = evaluateParentWrite(state, config, "edit", { path: "/repo/e.ts", oldText: "x", newText: "y" }, "/repo");
	assert.equal(r.allowed, false);
	assert.match(r.reason ?? "", /at most 3 file/);

	// per-rule independence in ONE turn: one warned unread edit AND one warned
	// over-file-cap edit AND one warned over-line edit.
	state = createDelegationState();
	for (const p of ["/repo/a.ts", "/repo/b.ts", "/repo/c.ts", "/repo/d.ts"]) state.viewedFiles.add(p);
	assert.equal(evaluateParentWrite(state, config, "write", { path: "/repo/w.ts", content: "x\n" }).allowed, true);
	assert.equal(
		evaluateParentWrite(state, config, "edit", { path: "/repo/unread.ts", oldText: "a", newText: "b" }, "/repo").allowed,
		true,
	);
	assert.equal(
		evaluateParentWrite(state, config, "edit", { path: "/repo/a.ts", oldText: "x", newText: "y" }, "/repo").allowed,
		true,
	);
	// b.ts is the 4th distinct file: file-cap first offense warns
	assert.equal(
		evaluateParentWrite(state, config, "edit", { path: "/repo/b.ts", oldText: "x", newText: "y" }, "/repo").allowed,
		true,
	);
	// c.ts with a 61-line edit: single-edit line-cap first offense warns
	assert.equal(
		evaluateParentWrite(state, config, "edit", { path: "/repo/c.ts", oldText: R1_BIG_OLD, newText: R1_BIG_NEW }, "/repo")
			.allowed,
		true,
	);
	// every rule has now warned once in this turn: the same rules deny
	assert.equal(
		evaluateParentWrite(state, config, "edit", { path: "/repo/unread2.ts", oldText: "a", newText: "b" }, "/repo").allowed,
		false,
	);
	assert.equal(
		evaluateParentWrite(state, config, "edit", { path: "/repo/d.ts", oldText: R1_BIG_OLD, newText: R1_BIG_NEW }, "/repo")
			.allowed,
		false,
	);
	assert.equal(
		evaluateParentWrite(state, config, "edit", { path: "/repo/d.ts", oldText: "x", newText: "y" }, "/repo").allowed,
		false,
	);

	// warn-once state is per turn: a new prompt resets it
	resetTurnState(state, classifyTurn("Implement something else", config));
	r = evaluateParentWrite(state, config, "write", { path: "/repo/w3.ts", content: R1_BIG_NEW });
	assert.equal(r.allowed, true);
	assert.match(r.warning ?? "", /cap: 60/);

	// softFirstOffense: false keeps the hard deny on the first offense
	const hardConfig = enforceConfig({ softFirstOffense: false });
	state = createDelegationState();
	r = evaluateParentWrite(state, hardConfig, "write", { path: "/repo/w.ts", content: R1_BIG_NEW });
	assert.equal(r.allowed, false);
	assert.match(r.reason ?? "", /cap: 60/);
	assert.equal(r.warning, undefined);

	// warn mode is unchanged: violation still returns allowed=false + reason
	const warnConfig = { ...DEFAULT_DELEGATION_CONFIG, mode: "warn" as const, softFirstOffense: true };
	state = createDelegationState();
	r = evaluateParentWrite(state, warnConfig, "write", { path: "/repo/w.ts", content: R1_BIG_NEW });
	assert.equal(r.allowed, false);
	assert.match(r.reason ?? "", /cap: 60/);
	assert.equal(r.warning, undefined);
});

test("R2 pure (ticket drr/03): the edit cap is a combined budget — default 3 files within maxEditLines; the 4th file or the line overflow routes to coder; configured caps are honored; unread-file rule unchanged", () => {
	const cfg = enforceConfig();
	const edit = (state: ReturnType<typeof createDelegationState>, c: typeof DEFAULT_DELEGATION_CONFIG, p: string) =>
		evaluateParentWrite(state, c, "edit", { path: p, oldText: "x", newText: "y" }, "/repo");
	const viewed = (...paths: string[]) => {
		const s = createDelegationState();
		for (const p of paths) s.viewedFiles.add(p);
		return s;
	};

	assert.equal(DEFAULT_DELEGATION_CONFIG.maxEditedFilesPerTurn, 3);
	assert.equal(DEFAULT_DELEGATION_CONFIG.maxEditLines, 60);

	// 3 files in one turn (within 60 changed lines) stay in the parent, silently.
	let state = viewed("/repo/a.ts", "/repo/b.ts", "/repo/c.ts", "/repo/d.ts", "/repo/e.ts");
	assert.equal(edit(state, cfg, "/repo/a.ts").allowed, true);
	assert.equal(edit(state, cfg, "/repo/b.ts").allowed, true);
	const third = edit(state, cfg, "/repo/c.ts");
	assert.equal(third.allowed, true, "a three-file small fix stays in the parent");
	assert.equal(third.warning, undefined, "within both budgets: no warning");
	// 4th file: R1 warn-once + steer to coder, then a 5th hard-denies
	const fourth = edit(state, cfg, "/repo/d.ts");
	assert.equal(fourth.allowed, true, "R1: the over-cap 4th file warns once and proceeds");
	assert.match(fourth.warning ?? "", /at most 3 file\(s\) per turn/);
	assert.match(fourth.warning ?? "", /coder/);
	const fifth = edit(state, cfg, "/repo/e.ts");
	assert.equal(fifth.allowed, false);
	assert.match(fifth.reason ?? "", /at most 3 file\(s\) per turn/);
	assert.match(fifth.reason ?? "", /coder/);

	// Line overflow of a single edit still routes to coder, independent of the file count.
	state = viewed("/repo/a.ts", "/repo/b.ts");
	const big1 = evaluateParentWrite(state, cfg, "edit", { path: "/repo/a.ts", oldText: R1_BIG_OLD, newText: R1_BIG_NEW }, "/repo");
	assert.equal(big1.allowed, true);
	assert.match(big1.warning ?? "", /61 lines \(cap: 60\)/);
	const big2 = evaluateParentWrite(state, cfg, "edit", { path: "/repo/b.ts", oldText: R1_BIG_OLD, newText: R1_BIG_NEW }, "/repo");
	assert.equal(big2.allowed, false);
	assert.match(big2.reason ?? "", /61 lines \(cap: 60\)/);
	assert.match(big2.reason ?? "", /coder/);

	// Configured maxEditedFilesPerTurn: 4 is honored (4 files ok, the 5th warns).
	const cfg4 = enforceConfig({ maxEditedFilesPerTurn: 4 });
	state = viewed("/repo/a.ts", "/repo/b.ts", "/repo/c.ts", "/repo/d.ts", "/repo/e.ts");
	for (const p of ["/repo/a.ts", "/repo/b.ts", "/repo/c.ts", "/repo/d.ts"]) assert.equal(edit(state, cfg4, p).allowed, true);
	const over4 = edit(state, cfg4, "/repo/e.ts");
	assert.equal(over4.allowed, true, "R1 warn-once on the 5th file");
	assert.match(over4.warning ?? "", /at most 4 file\(s\) per turn/);

	// Configured maxEditedFilesPerTurn: 1 is honored (the 2nd file warns).
	const cfg1 = enforceConfig({ maxEditedFilesPerTurn: 1 });
	state = viewed("/repo/a.ts", "/repo/b.ts");
	assert.equal(edit(state, cfg1, "/repo/a.ts").allowed, true);
	const over1 = edit(state, cfg1, "/repo/b.ts");
	assert.equal(over1.allowed, true, "R1 warn-once on the 2nd file");
	assert.match(over1.warning ?? "", /at most 1 file\(s\) per turn/);

	// Unread-file rule unchanged: an edit still requires a session read (warn-once, then deny).
	state = createDelegationState();
	const unread1 = evaluateParentWrite(state, cfg, "edit", { path: "/repo/nope.ts", oldText: "a", newText: "b" }, "/repo");
	assert.equal(unread1.allowed, true);
	assert.match(unread1.warning ?? "", /unread file/);
	assert.equal(
		evaluateParentWrite(state, cfg, "edit", { path: "/repo/nope2.ts", oldText: "a", newText: "b" }, "/repo").allowed,
		false,
	);
});

// --- Ticket 08 / F1: maxEditLines is a per-turn TOTAL across the edited files -

const F1_LINES_35_OLD = Array.from({ length: 35 }, (_, i) => `old ${i}`).join("\n");
const F1_LINES_35_NEW = Array.from({ length: 35 }, (_, i) => `new ${i}`).join("\n");

test("F1 pure (ticket 08): maxEditLines is a per-turn total across the edited files — two 35-line edits: the 2nd is the R1 line-cap warn-once, further overflow hard-denies to coder; resets per turn; the single-edit cap still applies", () => {
	const config = enforceConfig();
	const viewed = (...paths: string[]) => {
		const s = createDelegationState();
		for (const p of paths) s.viewedFiles.add(p);
		return s;
	};
	const edit35 = (state: ReturnType<typeof createDelegationState>, p: string) =>
		evaluateParentWrite(state, config, "edit", { path: p, oldText: F1_LINES_35_OLD, newText: F1_LINES_35_NEW }, "/repo");

	// Two 35-line edits on two read files in one turn: 35 + 35 = 70 > 60 total.
	let state = viewed("/repo/a.ts", "/repo/b.ts", "/repo/c.ts");
	const first = edit35(state, "/repo/a.ts");
	assert.equal(first.allowed, true);
	assert.equal(first.warning, undefined, "the first 35-line edit is within the 60-line per-turn total");
	const second = edit35(state, "/repo/b.ts");
	assert.equal(second.allowed, true, "R1: the cumulative line-cap first offense warns once and proceeds");
	assert.match(second.warning ?? "", /70/);
	assert.match(second.warning ?? "", /cap: 60/);
	assert.match(second.warning ?? "", /total/);
	assert.match(second.warning ?? "", /coder/);
	assert.equal(second.reason, undefined);
	// Further overflow hard-denies with the coder routing reason
	const third = evaluateParentWrite(state, config, "edit", { path: "/repo/c.ts", oldText: "x", newText: "y" }, "/repo");
	assert.equal(third.allowed, false);
	assert.match(third.reason ?? "", /71/);
	assert.match(third.reason ?? "", /coder/);
	assert.equal(third.warning, undefined);
	const reedit = evaluateParentWrite(state, config, "edit", { path: "/repo/a.ts", oldText: "x", newText: "y" }, "/repo");
	assert.equal(reedit.allowed, false, "the turn total is already over the cap: any further edit hard-denies");
	assert.match(reedit.reason ?? "", /coder/);

	// The accumulator resets per user prompt.
	resetTurnState(state, classifyTurn("Implement another fix", config));
	const fresh = edit35(state, "/repo/c.ts");
	assert.equal(fresh.allowed, true);
	assert.equal(fresh.warning, undefined, "a fresh turn starts with a clean 60-line total");

	// maxEditLines still bounds each single edit (61 lines in one edit).
	state = viewed("/repo/a.ts");
	const big1 = evaluateParentWrite(state, config, "edit", { path: "/repo/a.ts", oldText: R1_BIG_OLD, newText: R1_BIG_NEW }, "/repo");
	assert.equal(big1.allowed, true);
	assert.match(big1.warning ?? "", /61 lines \(cap: 60\)/);
	const big2 = evaluateParentWrite(state, config, "edit", { path: "/repo/a.ts", oldText: R1_BIG_OLD, newText: R1_BIG_NEW }, "/repo");
	assert.equal(big2.allowed, false);
	assert.match(big2.reason ?? "", /61 lines \(cap: 60\)/);
	assert.match(big2.reason ?? "", /coder/);

	// softFirstOffense: false hard-denies the first cumulative overflow.
	const hardConfig = enforceConfig({ softFirstOffense: false });
	state = viewed("/repo/a.ts", "/repo/b.ts");
	assert.equal(
		evaluateParentWrite(state, hardConfig, "edit", { path: "/repo/a.ts", oldText: F1_LINES_35_OLD, newText: F1_LINES_35_NEW }, "/repo").allowed,
		true,
	);
	const hardOver = evaluateParentWrite(state, hardConfig, "edit", { path: "/repo/b.ts", oldText: F1_LINES_35_OLD, newText: F1_LINES_35_NEW }, "/repo");
	assert.equal(hardOver.allowed, false, "soft off: the cumulative overflow denies on the first offense");
	assert.match(hardOver.reason ?? "", /70/);
	assert.match(hardOver.reason ?? "", /coder/);
	assert.equal(hardOver.warning, undefined);
});

test("R1 pure: evaluateDiscovery allows the first budget overflow once with a warning, then denies; resets per turn; soft off denies immediately", () => {
	const config = enforceConfig({ softFirstOffense: true });
	let state = createDelegationState();
	state.turnMode = "security";
	state.discoveryBudget = 4;
	assert.equal(evaluateDiscovery(state, config, "read").allowed, true);
	assert.equal(evaluateDiscovery(state, config, "grep").allowed, true);
	assert.equal(evaluateDiscovery(state, config, "read").allowed, true);
	assert.equal(evaluateDiscovery(state, config, "grep").allowed, true);
	const over = evaluateDiscovery(state, config, "find");
	assert.equal(over.allowed, true, "first overflow is soft-allowed");
	assert.match(over.warning ?? "", /Discovery budget exceeded/);
	assert.match(over.warning ?? "", /explore/);
	assert.equal(over.reason, undefined);
	const overAgain = evaluateDiscovery(state, config, "ls");
	assert.equal(overAgain.allowed, false);
	assert.match(overAgain.reason ?? "", /Discovery budget exceeded/);
	assert.equal(overAgain.warning, undefined);
	// non-discovery tools are untouched
	assert.equal(evaluateDiscovery(state, config, "bash").allowed, true);

	// per-turn reset
	resetTurnState(state, classifyTurn("How does auth work?", config));
	assert.equal(state.discoveryBudget, 12);
	for (let i = 0; i < 12; i += 1) assert.equal(evaluateDiscovery(state, config, "read").allowed, true);
	assert.equal(evaluateDiscovery(state, config, "read").allowed, true, "first overflow warns again in the new turn");
	assert.equal(evaluateDiscovery(state, config, "read").allowed, false);

	// softFirstOffense: false denies the first overflow
	const hardConfig = enforceConfig({ softFirstOffense: false });
	state = createDelegationState();
	state.turnMode = "security";
	state.discoveryBudget = 4;
	for (let i = 0; i < 4; i += 1) evaluateDiscovery(state, hardConfig, "read");
	const first = evaluateDiscovery(state, hardConfig, "read");
	assert.equal(first.allowed, false);
	assert.match(first.reason ?? "", /Discovery budget exceeded/);
	assert.equal(first.warning, undefined);
});

test("R1 runtime: first same-rule parent violation in a turn notifies a steering warning and proceeds; the second blocks with the verbatim reason; per-rule independence holds", async () => {
	await withTempDir(async (cwd) => {
		const host = await startOrchestrator(cwd);
		await runPrompt(host, "Implement a fix");

		// small write is allowed silently
		let res = await host.fire("tool_call", { toolName: "write", input: { path: "src/new.ts", content: "x\n" } });
		assert.equal(res, undefined, "small write is allowed");
		assert.equal(host.notifications.length, 0);

		// unread edit: first warns + proceeds, second blocks
		res = await host.fire("tool_call", { toolName: "edit", input: { path: "src/unread.ts", oldText: "a", newText: "b" } });
		assert.equal(res, undefined);
		assert.ok(host.notifications.some((n) => n.type === "warning" && /unread file/.test(n.message)));
		host.notifications.length = 0;
		res = (await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/unread2.ts", oldText: "a", newText: "b" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(res?.block, true);
		assert.match(res?.reason ?? "", /unread file/);

		// discovery overflow (implement budget 6): 7th discovery call warns + proceeds, 8th blocks
		await host.fire("tool_call", { toolName: "read", input: { path: "src/a.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/a.ts" }, isError: false, content: [] });
		await host.fire("tool_call", { toolName: "read", input: { path: "src/b.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/b.ts" }, isError: false, content: [] });
		await host.fire("tool_call", { toolName: "grep", input: { pattern: "x" } });
		await host.fire("tool_call", { toolName: "find", input: { pattern: "*.ts" } });
		await host.fire("tool_call", { toolName: "grep", input: { pattern: "y" } });
		await host.fire("tool_call", { toolName: "find", input: { pattern: "*.js" } });
		host.notifications.length = 0;
		res = await host.fire("tool_call", { toolName: "ls", input: { path: "." } });
		assert.equal(res, undefined, "first discovery overflow proceeds");
		assert.ok(
			host.notifications.some((n) => n.type === "warning" && /Discovery budget exceeded/.test(n.message) && /explore/.test(n.message)),
		);
		res = (await host.fire("tool_call", { toolName: "read", input: { path: "src/c.ts" } })) as
			| { block?: boolean; reason?: string }
			| undefined;
		assert.equal(res?.block, true);
		assert.match(res?.reason ?? "", /Discovery budget exceeded/);

		// over-line-cap edit gets its warn-once in this turn; the second denies
		host.notifications.length = 0;
		res = await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/a.ts", oldText: R1_BIG_OLD, newText: R1_BIG_NEW },
		});
		assert.equal(res, undefined);
		assert.ok(host.notifications.some((n) => n.type === "warning" && /61 lines \(cap: 60\)/.test(n.message)));
		res = (await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/b.ts", oldText: R1_BIG_OLD, newText: R1_BIG_NEW },
		})) as { block?: boolean } | undefined;
		assert.equal(res?.block, true, "second over-line edit denies");
		res = (await host.fire("tool_call", { toolName: "edit", input: { path: "src/b.ts", oldText: "x", newText: "y" } })) as
			| { block?: boolean; reason?: string }
			| undefined;
		assert.equal(res?.block, true, "further overflow of the per-turn line total hard-denies");
		assert.match(res?.reason ?? "", /coder/);

		// next user prompt resets the warn-once state AND the per-turn line total;
		// in the fresh turn the file-cap rule gets its own warn-once
		await runPrompt(host, "Implement another fix");
		host.notifications.length = 0;
		res = await host.fire("tool_call", { toolName: "edit", input: { path: "src/a.ts", oldText: "x", newText: "y" } });
		assert.equal(res, undefined, "fresh turn: 1st file within both budgets, silent");
		res = await host.fire("tool_call", { toolName: "edit", input: { path: "src/b.ts", oldText: "x", newText: "y" } });
		assert.equal(res, undefined, "fresh turn: 2nd file within both budgets, silent");
		await host.fire("tool_call", { toolName: "read", input: { path: "src/c.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/c.ts" }, isError: false, content: [] });
		res = await host.fire("tool_call", { toolName: "edit", input: { path: "src/c.ts", oldText: "x", newText: "y" } });
		assert.equal(res, undefined, "fresh turn: 3rd file within both budgets, silent");
		assert.equal(host.notifications.length, 0);
		await host.fire("tool_call", { toolName: "read", input: { path: "src/d.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/d.ts" }, isError: false, content: [] });
		res = await host.fire("tool_call", { toolName: "edit", input: { path: "src/d.ts", oldText: "x", newText: "y" } });
		assert.equal(res, undefined, "file-cap first offense warns + proceeds");
		assert.ok(host.notifications.some((n) => n.type === "warning" && /at most 3 file/.test(n.message)));
		host.notifications.length = 0;
		res = (await host.fire("tool_call", { toolName: "edit", input: { path: "src/a.ts", oldText: "x", newText: "y" } })) as
			| { block?: boolean }
			| undefined;
		assert.equal(res, undefined);
	});
});

test("F1 runtime (ticket 08): the per-turn total line budget — the 2nd 35-line edit warns + proceeds, further overflow blocks with the coder reason, and the next prompt resets the accumulator", async () => {
	await withTempDir(async (cwd) => {
		const host = await startOrchestrator(cwd);
		await runPrompt(host, "Implement a fix");

		for (const f of ["src/a.ts", "src/b.ts", "src/c.ts"]) {
			await host.fire("tool_call", { toolName: "read", input: { path: f } });
			await host.fire("tool_result", { toolName: "read", input: { path: f }, isError: false, content: [] });
		}

		let res = await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/a.ts", oldText: F1_LINES_35_OLD, newText: F1_LINES_35_NEW },
		});
		assert.equal(res, undefined, "the first 35-line edit is allowed silently");
		host.notifications.length = 0;

		res = await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/b.ts", oldText: F1_LINES_35_OLD, newText: F1_LINES_35_NEW },
		});
		assert.equal(res, undefined, "R1: the cumulative overflow (70 > 60) warns and proceeds");
		assert.ok(
			host.notifications.some(
				(n) => n.type === "warning" && /70/.test(n.message) && /cap: 60/.test(n.message) && /coder/.test(n.message),
			),
			"the steering warning names the turn total and the coder role",
		);
		host.notifications.length = 0;

		res = (await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/c.ts", oldText: "x", newText: "y" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(res?.block, true, "further overflow hard-denies");
		assert.match(res?.reason ?? "", /coder/);
		assert.equal(host.notifications.length, 0, "the hard deny itself does not notify");

		// The next user prompt resets the accumulator.
		await runPrompt(host, "Implement another fix");
		res = await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/c.ts", oldText: F1_LINES_35_OLD, newText: F1_LINES_35_NEW },
		});
		assert.equal(res, undefined, "a fresh turn starts with a clean 60-line total");
	});
});

test("R1 runtime: softFirstOffense: false in project config restores the hard deny on the first offense", async () => {
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({ version: 1, delegation: { softFirstOffense: false } }),
		);
		const host = await startOrchestrator(cwd);
		await runPrompt(host, "Implement a fix");
		const res = (await host.fire("tool_call", {
			toolName: "write",
			input: { path: "src/new.ts", content: R1_BIG_NEW },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(res?.block, true, "hard deny on the first offense");
		assert.match(res?.reason ?? "", /cap: 60/);
		assert.equal(host.notifications.length, 0);
	});
});

test("R1 runtime: warn mode with softFirstOffense on still notifies on every offense and never blocks", async () => {
	await withTempDir(async (cwd) => {
		const host = await startOrchestrator(cwd);
		await host.runCommand("delegation", "warn");
		await runPrompt(host, "Audit auth for security vulnerabilities");
		for (let i = 0; i < 6; i += 1) {
			const res = await host.fire("tool_call", { toolName: "read", input: { path: `w${i}.ts` } });
			assert.equal(res, undefined, "warn mode never blocks");
		}
		const warnings = host.notifications.filter((n) => n.type === "warning" && /Discovery budget/i.test(n.message));
		assert.equal(warnings.length, 2, "every overflow past the security budget of 4 notifies (no warn-once in warn mode)");
	});
});

// --- 5. Read-only bash allowlist -------------------------------------------

test("isReadOnlyBashAllowed enforces strict shell allowlist", () => {
	const allowed = [
		"ls",
		"ls -la src",
		"wc -l src/index.ts",
		"stat foo",
		"stat -c '%a %n' src/index.ts",
		"stat foo | head -n 5",
		"git status",
		"git status --porcelain",
		"git diff --stat",
		"git log --oneline -n 10 | head -n 5",
		"git log --oneline | head -n 20",
		"git --no-pager -C /tmp/repo show HEAD | tail -n 5",
		"git log --grep='a && b' -n 5 | wc -l",
		"git branch --show-current",
		"git branch -a",
		"git branch -vv",
		"git branch --list 'feat/*'",
		"git branch --color",
		"git branch --color=always",
		"git branch --abbrev=8 -v",
		"git worktree list",
		"git worktree list --porcelain",
		"git worktree list --porcelain -z",
		"git worktree list -v",
		"git worktree list --verbose",
		"git tag",
		"git tag -l",
		"git tag --sort=-v:refname",
		'git tag --list "v*"',
		"git tag -l 'v1.*' 'v2.*'",
		"git -C /repo tag --sort=-v:refname | head -n 10",
		"git tag -n",
		"git tag -n5 -l 'v*'",
		"git tag --contains HEAD",
		"git tag --no-contains HEAD",
		"git tag --merged main",
		"git tag --no-merged main",
		"git tag --points-at HEAD",
		"git tag --format='%(refname:short)'",
		"git tag -i -l 'v*'",
		"git tag --ignore-case --column=dense --color=never",
		"git tag -ln5 'v*'",
		"git tag -l | head -n 20",
		"git worktree list | wc -l",
		"git -C /path worktree list",
		"git tag --list --sort -v:refname",
		"git tag -l -- -d",
		"git tag -l --sort -d v1",
		"git tag --contains",
		"git tag --contains main",
	];
	for (const cmd of allowed) {
		assert.equal(isReadOnlyBashAllowed(cmd), true, `expected allowed: ${cmd}`);
	}

	const denied = [
		"",
		"npm test",
		"pytest",
		"node --test",
		"git diff --output=/tmp/x",
		"git log --output /tmp/x",
		"git show --ext-diff HEAD",
		"git -c core.pager=sh log",
		"git branch --unset-up",
		"git branch --set-up=origin/foo",
		"git branch --edit-desc",
		"git branch -uorigin/bar",
		"git branch -D foo",
		"git branch -d foo",
		"git branch -m old new",
		"git branch new-branch",
		"git branch --color new-branch",
		"git branch --abbrev new-branch",
		"git branch --column new-branch",
		"git worktree",
		"git worktree add /tmp/x",
		"git worktree remove /tmp/x",
		"git worktree prune",
		"git worktree move a b",
		"git worktree lock /tmp/x",
		"git worktree unlock /tmp/x",
		"git worktree repair",
		"git worktree list --expire=now",
		"git worktree list extra-arg",
		"git worktree list --",
		"git tag v1.0",
		"git tag -a v1.0 -m msg",
		"git tag --annotate v1.0 --message msg",
		"git tag -s v1.0 -m msg",
		"git tag --sign v1.0",
		"git tag -u keyid v1.0",
		"git tag --local-user=keyid v1.0",
		"git tag -F msg.txt v1.0",
		"git tag --file=msg.txt v1.0",
		"git tag -d v1.0",
		"git tag --delete v1.0",
		"git tag -f v1.0",
		"git tag --force v1.0",
		"git tag -v v1.0",
		"git tag --verify v1.0",
		"git tag -e v1.0",
		"git tag --edit v1.0",
		"git tag --cleanup=strip v1.0",
		"git tag --create-reflog v1.0",
		"git tag --color v1.0",
		"git tag --sort=-v:refname v1.0",
		"git tag -- v1.0",
		"git tag -nfoo",
		"git tag -la v1.0",
		"git tag -ld v1.0",
		"git tag -nl",
		"git tag -n v1.0",
		"git tag --list=foo",
		"git tag --sort",
		"git tag --format=x t",
		"git tag --column t",
		"git tag -i t",
		"git tag --omit-empty t",
		"git tag --no-column t",
		"git tag --contains -l v1.0",
		"git tag --merged -l v1.0",
		"git tag --contains -d v1",
		"git worktree list --porcelain=1",
		"git -c core.pager=cat tag",
		"ls @(npm test)",
		"git status && rm -rf /",
		"git status; echo hi",
		"git status || true",
		"git diff > out.txt",
		"cat < /etc/passwd",
		"echo $(whoami)",
		'git log "$(whoami)"',
		"git log `whoami`",
		"ls <(echo hi)",
		"ls\nrm -rf /",
		"stat foo && rm -rf /",
		"stat foo > out.txt",
		"stat foo | grep size",
		"git log | xargs rm",
		"git checkout -b foo",
	];
	for (const cmd of denied) {
		assert.equal(isReadOnlyBashAllowed(cmd), false, `expected denied: ${cmd}`);
	}
});

test("RB-6: isReadOnlyBashAllowed permits documented read-only gh inspection and safe git preflight while blocking mutations", () => {
	const allowed = [
		"gh auth status",
		"gh pr view 55",
		"gh pr view 55 --json title,state,headRefName",
		"gh pr list --state merged --search \"merged:>=2026-01-01\"",
		"gh pr checks 55 --repo owner/repo",
		"gh pr diff 55 | head -n 40",
		"gh pr status",
		"gh run list --repo owner/repo --limit 10",
		"gh run view 12345 --repo owner/repo --log-failed",
		"gh issue list --repo owner/repo --json number,title",
		"gh issue view 42",
		"gh release list --limit 5",
		"gh release view v1.0.0",
		"git merge-base --is-ancestor dev HEAD",
		"git merge-base dev HEAD",
		"git describe --tags --abbrev=0",
		"git describe --always --dirty",
		"git fetch",
		"git fetch origin",
		"git fetch origin dev",
		"git fetch --tags",
		"git fetch --all",
		"git fetch --dry-run origin",
		"git --no-pager -C /repo fetch origin",
	];
	for (const cmd of allowed) {
		assert.equal(isReadOnlyBashAllowed(cmd), true, `expected allowed: ${cmd}`);
	}

	const denied = [
		"gh",
		"gh pr",
		"gh auth login",
		"gh auth logout",
		"gh auth token",
		"gh auth status --show-token",
		"gh auth status -t",
		"gh pr create --fill",
		"gh pr merge 55 --squash --delete-branch",
		"gh pr edit 55 --title new",
		"gh pr comment 55 --body hi",
		"gh pr close 55",
		"gh pr checkout 55",
		"gh pr review 55 --approve",
		"gh issue create --title bug",
		"gh issue edit 42 --title x",
		"gh issue close 42",
		"gh release create v1.0.0",
		"gh release delete v1.0.0",
		"gh release download v1.0.0",
		"gh run rerun 123",
		"gh run cancel 123",
		"gh run watch 123",
		"gh api repos/owner/repo/pulls/55",
		"gh pr view 55 && rm -rf /",
		"gh pr list; echo pwned",
		"gh pr view 55 > pr.txt",
		"gh pr view $(whoami)",
		"gh pr view 55 | xargs rm",
		"git fetch origin dev:dev",
		"git fetch origin +refs/heads/main:refs/heads/main",
		"git fetch origin :branch",
		"git fetch -- origin dev:dev",
		"git fetch --force origin",
		"git fetch -f origin",
		"git fetch --prune",
		"git fetch -p",
		"git fetch --prune-tags",
		"git fetch -P",
		"git fetch -fp origin",
		"git fetch -u origin dev",
		"git fetch --update-head-ok origin dev",
		"git fetch --upload-pack=evil origin",
		"git -c core.sshCommand=evil fetch origin",
		"git checkout dev",
		"git switch dev",
		"git pull --ff-only",
		"git merge --ff-only main",
		"git tag -a v1.0.0 -m v1.0.0",
	];
	for (const cmd of denied) {
		assert.equal(isReadOnlyBashAllowed(cmd), false, `expected denied: ${cmd}`);
	}
});

test("RB-7: classifyCommitOrPrCommand and delegation-runtime gate gh pr merge through evaluateCompletionGate", async () => {
	assert.equal(classifyCommitOrPrCommand("gh pr merge 123 --squash --delete-branch"), "pr-merge");
	assert.equal(classifyCommitOrPrCommand("gh pr merge 123 --merge"), "pr-merge");
	assert.equal(isCommitOrPrCommand("gh pr merge 123 --squash --delete-branch"), true);
	assert.equal(isCommitOrPrCommand("gh pr merge 123 --merge"), true);
	assert.equal(classifyCommitOrPrCommand("gh pr merge 123 && rm -rf /"), null);
	assert.equal(classifyCommitOrPrCommand("gh pr merge 123; echo hi"), null);
	assert.equal(classifyCommitOrPrCommand("gh pr merge $(whoami)"), null);

	// evaluateCompletionGate reports pending post-edit gates
	const cfg = enforceConfig();
	const state = createDelegationState();
	recordFileMutation(state, cfg, "src/a.ts", 80, 100);
	assert.deepEqual(evaluateCompletionGate(state, cfg).pending, ["tests", "code-review"]);

	// Runtime integration: gh pr merge is blocked while tests/review are pending;
	// clearing those soft gates does not replace central authorization.
	await withTempDir(async (cwd) => {
		const host = await startOrchestrator(cwd);
		await runPrompt(host, "Merge PR after verifying");

		const t0 = Date.now();
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "c1",
			status: "completed",
			role: "coder",
			startedAt: t0,
			finishedAt: t0 + 100,
			activitySummary: {
				editedFiles: [
					{ path: "src/a.ts", changedLines: 40, lastEditAt: t0 + 50 },
					{ path: "src/b.ts", changedLines: 40, lastEditAt: t0 + 60 },
				],
				passedCommands: [],
				lastEditAt: t0 + 60,
			},
		});

		const blockedMerge = (await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "gh pr merge 42 --squash --delete-branch" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blockedMerge?.block, true);
		assert.match(blockedMerge?.reason ?? "", /tests/i);
		assert.match(blockedMerge?.reason ?? "", /code-review/i);

		// Verify tests & review
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "c2",
			status: "completed",
			role: "coder",
			startedAt: t0 + 110,
			finishedAt: t0 + 150,
			activitySummary: {
				editedFiles: [],
				passedCommands: [{ command: "node --test", at: t0 + 130 }],
			},
		});
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "rev1",
			status: "completed",
			role: "reviewer",
			startedAt: t0 + 160,
			finishedAt: t0 + 200,
			report: { status: "ok", summary: "ok", unresolved: [] },
		});

		await withEnv({ PI_ALLOW_CAPABILITIES: "gh:write" }, async () => {
			const mergeAfterVerified = (await host.fire("tool_call", {
				toolName: "bash",
				input: { command: "gh pr merge 42 --merge" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(mergeAfterVerified?.block, true, "legacy exact entries cannot authorize a headless merge");
			assert.match(mergeAfterVerified?.reason ?? "", /gh:write/);
			assert.match(mergeAfterVerified?.reason ?? "", /no ambient environment grant|approval-required/i);
			assert.doesNotMatch(mergeAfterVerified?.reason ?? "", /tests|code-review/i);
		});
	});
});

// --- 6. Role->model routing via subagent tool_call -------------------------

test("subagent tool_call routes configured models in-place, guards explicit overrides, and works when mode=off", async () => {
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				delegation: {
					roles: {
						explore: { provider: "example", model: "fast-model" },
						research: { provider: "example", model: "fast-model" },
						coder: { provider: "example", model: "coding-model" },
					},
				},
			}),
		);

		const host = await startOrchestrator(cwd, {
			modelRegistry: {
				getProviderAuthStatus: (provider: string) =>
					provider === "example" ? { configured: true } : { configured: false },
			},
		});
		await runPrompt(host, "Implement the feature");

		// Single-run explore role injects provider/model/thinking/tools
		const exploreInput: Record<string, unknown> = { role: "explore", task: "find routes" };
		assert.equal(await host.fire("tool_call", { toolName: "subagent", input: exploreInput }), undefined);
		assert.equal(exploreInput.provider, "example");
		assert.equal(exploreInput.model, "fast-model");
		assert.equal(exploreInput.thinking, "medium");
		assert.deepEqual(exploreInput.tools, ["read", "grep", "find", "ls", "bash"]);

		// Single-run reviewer role inherits parent model (no provider/model set)
		// Dirty a review file first so single-final-review duplication guard allows launching reviewer
		await host.fire("tool_result", {
			toolName: "write",
			input: { path: path.join(cwd, "src", "feature.ts"), content: "export const a = 1;\n" },
			isError: false,
			content: [],
		});
		const reviewerInput: Record<string, unknown> = { role: "reviewer", task: "review diff" };
		assert.equal(await host.fire("tool_call", { toolName: "subagent", input: reviewerInput }), undefined);
		assert.equal("provider" in reviewerInput, false);
		assert.equal("model" in reviewerInput, false);
		assert.equal(reviewerInput.thinking, "high");
		assert.deepEqual(reviewerInput.tools, ["read", "grep", "find", "ls", "bash"]);

		// Plan tasks[] resolves roles per step
		const planInput: Record<string, unknown> = {
			tasks: [
				{ id: "s1", role: "research", task: "read docs" },
				{ id: "s2", role: "coder", task: "implement", dependsOn: ["s1"] },
			],
		};
		assert.equal(await host.fire("tool_call", { toolName: "subagent", input: planInput }), undefined);
		const tasks = planInput.tasks as Record<string, unknown>[];
		assert.equal(tasks[0]?.provider, "example");
		assert.equal(tasks[0]?.model, "fast-model");
		assert.equal(tasks[0]?.thinking, "low");
		assert.deepEqual(tasks[0]?.tools, ["read", "grep", "find", "ls", "bash"]);
		assert.equal(tasks[1]?.provider, "example");
		assert.equal(tasks[1]?.model, "coding-model");
		assert.equal(tasks[1]?.thinking, "high");

		// Unknown role rejected cleanly
		const unknownRes = (await host.fire("tool_call", {
			toolName: "subagent",
			input: { role: "wizard", task: "do magic" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(unknownRes?.block, true);
		assert.match(unknownRes?.reason ?? "", /explore/);
		assert.match(unknownRes?.reason ?? "", /reviewer/);

		// Explicit provider/model with role denied when prompt has no model mention
		const overrideRes = (await host.fire("tool_call", {
			toolName: "subagent",
			input: { role: "explore", provider: "example-anthropic", model: "frontier-model", task: "search" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(overrideRes?.block, true);
		assert.match(overrideRes?.reason ?? "", /Omit provider\/model/);

		// Explicit provider/model is rejected when the prompt only mentions a model name
		await runPrompt(host, "Use opus for explore on this search");
		const blockedWithMention = (await host.fire("tool_call", {
			toolName: "subagent",
			input: {
				role: "explore",
				provider: "example-anthropic",
				model: "frontier-model",
				task: "search",
			},
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blockedWithMention?.block, true);
		assert.match(blockedWithMention?.reason ?? "", /Omit provider\/model/);

		// Allowed when !direct AND role routing still resolves when provider/model omitted
		await runPrompt(host, "!direct Run a check");
		const directOverride: Record<string, unknown> = {
			role: "explore",
			provider: "example-anthropic",
			model: "frontier-model",
			task: "search",
		};
		assert.equal(await host.fire("tool_call", { toolName: "subagent", input: directOverride }), undefined);
		const directRouted: Record<string, unknown> = { role: "explore", task: "search" };
		assert.equal(await host.fire("tool_call", { toolName: "subagent", input: directRouted }), undefined);
		assert.equal(directRouted.provider, "example");
		assert.equal(directRouted.model, "fast-model");

		// Role routing still resolves even when mode: "off"
		await host.runCommand("delegation", "off");
		await runPrompt(host, "Normal prompt");
		const offRouted: Record<string, unknown> = { role: "coder", task: "write code" };
		assert.equal(await host.fire("tool_call", { toolName: "subagent", input: offRouted }), undefined);
		assert.equal(offRouted.provider, "example");
		assert.equal(offRouted.model, "coding-model");
	});
});

test("built-in roles inherit without auth warnings while user-configured models pass through", async () => {
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				delegation: {
					roles: {
						coder: { provider: "custom-no-auth", model: "custom-coder", thinking: "high" },
					},
				},
			}),
		);

		const host = await startOrchestrator(cwd, {
			modelRegistry: {
				getProviderAuthStatus: () => ({ configured: false }),
			},
		});
		await runPrompt(host, "Implement change");

		// Built-in explore inherits without setting provider/model
		const exploreInput: Record<string, unknown> = { role: "explore", task: "search" };
		assert.equal(await host.fire("tool_call", { toolName: "subagent", input: exploreInput }), undefined);
		assert.equal("provider" in exploreInput, false);
		assert.equal("model" in exploreInput, false);
		assert.equal(exploreInput.thinking, "medium");
		assert.deepEqual(exploreInput.tools, ["read", "grep", "find", "ls", "bash"]);
		assert.equal(host.notifications.filter((n) => /falling back/i.test(n.message)).length, 0);

		// User-configured coder still passes its configured provider/model through
		const coderInput: Record<string, unknown> = { role: "coder", task: "code" };
		assert.equal(await host.fire("tool_call", { toolName: "subagent", input: coderInput }), undefined);
		assert.equal(coderInput.provider, "custom-no-auth");
		assert.equal(coderInput.model, "custom-coder");
	});
});

// --- 7. Post-edit test + thresholded code-review gates --------------------

test("doc-only edit does not arm tests or review gate", async () => {
	await withTempDir(async (cwd) => {
		const host = await startOrchestrator(cwd);
		await runPrompt(host, "Update docs");
		await host.fire("tool_call", { toolName: "read", input: { path: "README.md" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "README.md" }, isError: false, content: [] });
		await host.fire("tool_call", { toolName: "edit", input: { path: "README.md", oldText: "a", newText: "b" } });
		await host.fire("tool_result", {
			toolName: "edit",
			input: { path: "README.md", oldText: "a", newText: "b" },
			isError: false,
			content: [],
		});

		const commitCheck = await host.fire("tool_call", { toolName: "bash", input: { command: "git commit -m 'docs'" } });
		assert.equal(commitCheck, undefined);
		const settle = await fireBoundary(host);
		assert.notEqual(settle.continue, true);
	});
});

test("single small .ts edit arms tests gate only, ignores weak/stale test runs, and clears on coder pass", async () => {
	await withTempDir(async (cwd) => {
		const host = await startOrchestrator(cwd);
		await runPrompt(host, "Fix one bug");
		await host.fire("tool_call", { toolName: "read", input: { path: "src/app.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/app.ts" }, isError: false, content: [] });
		await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/app.ts", oldText: "a", newText: "b" },
		});
		const editAt = Date.now();
		await host.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/app.ts", oldText: "a", newText: "b" },
			isError: false,
			content: [],
		});

		// git commit blocked for tests (not code-review)
		const commitBlocked = (await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "git commit -m 'fix'" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(commitBlocked?.block, true);
		assert.match(commitBlocked?.reason ?? "", /test/i);
		assert.doesNotMatch(commitBlocked?.reason ?? "", /review/i);

		// Weak command / dev server / stale command before edit must NOT clear tests gate
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r1",
			status: "completed",
			role: "coder",
			startedAt: editAt - 500,
			finishedAt: editAt + 500,
			activitySummary: {
				editedFiles: [],
				passedCommands: [
					{ command: "node --test || true", at: editAt + 100 },
					{ command: "uvicorn app:main", at: editAt + 200 },
					{ command: "node --test", at: editAt - 100 },
				],
			},
		});
		const stillBlocked = await fireBoundary(host);
		assert.equal(stillBlocked.continue, true);
		assert.ok(
			stillBlocked.entries.some(
				(e) => (e as { customType?: string }).customType === "orchestrator-delegation-gate",
			),
		);

		// Valid passing test run after last edit clears tests gate
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "r2",
			status: "completed",
			role: "coder",
			startedAt: editAt + 600,
			finishedAt: editAt + 900,
			activitySummary: {
				editedFiles: [],
				passedCommands: [{ command: "node --test", at: editAt + 800 }],
			},
		});

		const commitAllowed = await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "git commit -m 'fix'" },
		});
		assert.equal(commitAllowed, undefined);

		const settleAllowed = await fireBoundary(host);
		assert.notEqual(settleAllowed.continue, true);

		// Successful git commit clears dirty state
		await host.fire("tool_result", {
			toolName: "bash",
			input: { command: "git commit -m 'fix'" },
			isError: false,
			content: [],
		});
	});
});

test("multi-file or large edit arms tests + review gates, requires fresh reviewer completion, and respects override & settleAttemptCap", async () => {
	await withTempDir(async (cwd) => {
		const host = await startOrchestrator(cwd);
		await runPrompt(host, "Implement multi-file change");

		const t0 = Date.now();
		// Coder subagent edits 2 files and runs passing tests
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "c1",
			status: "completed",
			role: "coder",
			startedAt: t0,
			finishedAt: t0 + 1000,
			activitySummary: {
				editedFiles: [
					{ path: "src/one.ts", changedLines: 10 },
					{ path: "src/two.ts", changedLines: 10 },
					{ path: "src/three.ts", changedLines: 10 },
				],
				passedCommands: [{ command: "pytest -q", at: t0 + 900 }],
				lastEditAt: t0 + 500,
			},
		});

		// Tests passed, so only code-review remains pending
		const blocked = (await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "git commit -m 'feat'" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blocked?.block, true);
		assert.match(blocked?.reason ?? "", /review/i);

		// Stale reviewer started BEFORE lastReviewEditAt does NOT clear review gate
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "rev-stale",
			status: "completed",
			role: "reviewer",
			startedAt: t0 + 100,
			finishedAt: t0 + 1100,
		});
		assert.equal(
			((await host.fire("tool_call", { toolName: "bash", input: { command: "git push" } })) as { block?: boolean })
				?.block,
			true,
		);

		// Failed reviewer does NOT clear review gate
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "rev-fail",
			status: "failed",
			role: "reviewer",
			startedAt: t0 + 1200,
			finishedAt: t0 + 1300,
		});
		assert.equal(
			((await host.fire("tool_call", { toolName: "bash", input: { command: "gh pr create" } })) as { block?: boolean })
				?.block,
			true,
		);

		// orchestrator_override clears the overridden gate state so this settle and a subsequent read-only settle pass
		await host.fire("input", { text: "/gate override testing override", source: "interactive" });
		const overriddenSettle = await fireBoundary(host);
		assert.notEqual(overriddenSettle.continue, true);
		const readOnlySettle = await fireBoundary(host);
		assert.notEqual(readOnlySettle.continue, true);

		// A new edit re-arms the gate; subsequent settles hit settleAttemptCap (2) then fail open
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "c2",
			status: "completed",
			role: "coder",
			startedAt: t0 + 2000,
			finishedAt: t0 + 2500,
			activitySummary: {
				editedFiles: [
					{ path: "src/one.ts", changedLines: 10 },
					{ path: "src/two.ts", changedLines: 10 },
					{ path: "src/three.ts", changedLines: 10 },
				],
				passedCommands: [{ command: "pytest -q", at: t0 + 2400 }],
				lastEditAt: t0 + 2200,
			},
		});
		const b1 = await fireBoundary(host);
		assert.equal(b1.continue, true);
		const b2 = await fireBoundary(host);
		assert.equal(b2.continue, true);
		const capOpen = await fireBoundary(host);
		assert.notEqual(capOpen.continue, true);

		// Fresh completed reviewer clears review gate -> commit succeeds & clears dirty state
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "rev-ok",
			status: "completed",
			role: "reviewer",
			startedAt: t0 + 3000,
			finishedAt: t0 + 3200,
			report: { status: "ok", summary: "ok", unresolved: [] },
		});
		assert.equal(
			await host.fire("tool_call", { toolName: "bash", input: { command: "git commit -m 'feat'" } }),
			undefined,
		);
		await host.fire("tool_result", {
			toolName: "bash",
			input: { command: "git commit -m 'feat'" },
			isError: false,
			content: [],
		});

		// Dirty state cleared -> next settle passes
		await runPrompt(host, "Next task");
		const cleanSettle = await fireBoundary(host);
		assert.notEqual(cleanSettle.continue, true);
	});
});

// --- 8. Child worker exemption ---------------------------------------------

test("delegated worker sessions are completely inert to parent delegation guardrails", async () => {
	await withTempDir(async (cwd) => {
		const worker = await startOrchestrator(cwd, { role: "worker" });
		const { sections } = await runPrompt(worker, "Do worker tasks");
		assert.equal(sections[DELEGATION_SECTION], undefined);

		// Worker can read/edit/write/bash freely
		for (let i = 0; i < 10; i += 1) {
			assert.equal(await worker.fire("tool_call", { toolName: "read", input: { path: `f${i}.ts` } }), undefined);
		}
		assert.equal(
			await worker.fire("tool_call", { toolName: "write", input: { path: "src/w.ts", content: "x" } }),
			undefined,
		);
		assert.equal(
			await worker.fire("tool_call", { toolName: "edit", input: { path: "src/x.ts", oldText: "a", newText: "b" } }),
			undefined,
		);
		assert.equal(
			await worker.fire("tool_call", { toolName: "bash", input: { command: "npm test" } }),
			undefined,
		);
		await worker.fire("tool_result", {
			toolName: "write",
			input: { path: "src/w.ts", content: "x" },
			isError: false,
			content: [],
		});

		const settle = await fireBoundary(worker);
		assert.notEqual(settle.continue, true);
		assert.equal(worker.commands.has("delegation"), false);
	});
});

// --- 9. before_agent_start section injection without systemPrompt ----------

test("before_agent_start appends delegation persona and directive without setting systemPrompt or rewriting sections", async () => {
	await withTempDir(async (cwd) => {
		const host = await startOrchestrator(cwd);
		const { event, res, sections } = await runPrompt(host, "Implement a new module");
		const returned = res as { systemPrompt?: unknown } | undefined;
		assert.equal(returned?.systemPrompt, undefined);
		const delivery = lastModeDelivery(host);
		assert.equal(delivery.entry.message.customType, CONTEXT_DELTA_MESSAGE_TYPE);
		assert.equal(delivery.entry.message.display, false);
		assert.match(delivery.payload.directive ?? "", /Mode: implement \(direct discovery budget: 6\)\./);
		assert.equal(event.systemPrompt, "base system prompt");
		assert.deepEqual(sections, {});
		const section = delivery.payload.section ?? "";
		assert.match(section, /explore/);
		assert.match(section, /coder/);
		assert.match(section, /reviewer/);
		assert.match(section, /Override:.*subagent/);
		assert.ok(section.length <= 4096, `delegation section must be <= 4096 chars, got ${section.length}`);
	});
});

// --- 10. /delegation command -----------------------------------------------

test("/delegation command toggles modes, reloads on-disk config, and outputs status and --json", async () => {
	await withTempDir(async (cwd) => {
		const host = await startOrchestrator(cwd);
		await runPrompt(host, "Implement task");

		await host.runCommand("delegation");
		const statusText = String(host.messages.at(-1)?.message.content ?? "");
		assert.match(statusText, /enforce/);
		assert.match(statusText, /explore/);

		// On-disk config updates must be reflected immediately on /delegation and /delegation --json
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				delegation: {
					roles: {
						explore: { provider: "custom-reloaded", model: "fast-reloaded", thinking: "low" },
					},
				},
			}),
		);
		await host.runCommand("delegation");
		const reloadedText = String(host.messages.at(-1)?.message.content ?? "");
		assert.match(reloadedText, /custom-reloaded\/fast-reloaded/);

		await host.runCommand("delegation", "warn");
		assert.match(String(host.messages.at(-1)?.message.content ?? ""), /warn/);

		await host.runCommand("delegation", "--json");
		const parsed = JSON.parse(String(host.messages.at(-1)?.message.content ?? "")) as {
			mode: string;
			state: { turnMode: string };
			roles: Record<string, { provider?: string; model?: string }>;
		};
		assert.equal(parsed.mode, "warn");
		assert.equal(parsed.state.turnMode, "implement");
		assert.equal(parsed.roles.explore?.provider, "custom-reloaded");
		assert.equal(parsed.roles.explore?.model, "fast-reloaded");
	});
});

test("/delegation reloads orchestrator-delegation.json on disk immediately after session_start without before_agent_start", async () => {
	await withTempDir(async (cwd) => {
		const agentDir = process.env.PI_CODING_AGENT_DIR!;
		await mkdir(agentDir, { recursive: true });
		const globalConfigPath = path.join(agentDir, DELEGATION_CONFIG_BASENAME);
		await writeFile(
			globalConfigPath,
			JSON.stringify({
				roles: {
					explore: { provider: "initial-prov", model: "initial-model", thinking: "low" },
				},
			}),
		);

		const host = await startOrchestrator(cwd);

		// Modify orchestrator-delegation.json on disk after session_start without firing before_agent_start
		await writeFile(
			globalConfigPath,
			JSON.stringify({
				roles: {
					explore: { provider: "updated-prov", model: "updated-model", thinking: "high" },
					"custom-role": { provider: "custom-p", model: "custom-m", thinking: "medium", description: "Added on disk" },
				},
			}),
		);

		await host.runCommand("delegation");
		const statusText = String(host.messages.at(-1)?.message.content ?? "");
		assert.match(statusText, /updated-prov\/updated-model/);
		assert.match(statusText, /custom-role: custom-p\/custom-m/);
		assert.doesNotMatch(statusText, /initial-prov\/initial-model/);

		await host.runCommand("delegation", "--json");
		const parsed = JSON.parse(String(host.messages.at(-1)?.message.content ?? "")) as {
			roles: Record<string, { provider?: string; model?: string; thinking?: string }>;
		};
		assert.equal(parsed.roles.explore?.provider, "updated-prov");
		assert.equal(parsed.roles.explore?.model, "updated-model");
		assert.equal(parsed.roles.explore?.thinking, "high");
		assert.equal(parsed.roles["custom-role"]?.provider, "custom-p");
	});
});

// --- Pure helpers smoke tests ----------------------------------------------

test("pure delegation helpers verify commands and gate state accurately", () => {
	const state = createDelegationState();
	const cfg = enforceConfig();
	resetTurnState(state, classifyTurn("Implement", cfg));

	assert.equal(isCommitOrPrCommand("git commit -m 'x'"), true);
	assert.equal(isCommitOrPrCommand("git --no-pager -C /repo push origin main"), true);
	assert.equal(isCommitOrPrCommand("gh pr create --fill"), true);
	assert.equal(isCommitOrPrCommand("git status"), false);

	assert.equal(isVerifyCommand("node --test foo.test.ts", cfg), true);
	assert.equal(isVerifyCommand("custom-runner --all", cfg, "custom-runner"), true);
	assert.equal(isVerifyCommand("node --test || true", cfg), false);
	assert.equal(isVerifyCommand("uvicorn main:app", cfg), false);

	recordFileMutation(state, cfg, "src/a.ts", 80, 100);
	assert.deepEqual(evaluateCompletionGate(state, cfg).pending, ["tests", "code-review"]);
	assert.equal(recordPassedCommand(state, cfg, "node --test", 90), false);
	assert.equal(recordPassedCommand(state, cfg, "node --test", 110), true);
	assert.deepEqual(evaluateCompletionGate(state, cfg).pending, ["code-review"]);

	recordChildSettled(state, cfg, {
		runId: "r-sec",
		status: "completed",
		role: "security-reviewer",
		startedAt: 100,
		finishedAt: 150,
		report: { status: "ok", summary: "ok", unresolved: [] },
	});
	assert.deepEqual(evaluateCompletionGate(state, cfg).pending, []);

	recordSteer(state, cfg, "subagent_interrupt", { id: "r1" });
	assert.equal(state.escalationUnlocked, false);
	clearDirtyState(state);
	assert.equal(state.testsRequired, false);
	assert.equal(state.reviewRequired, false);
});

// --- Regression tests for code-review findings (1-7) ----------------------

test("Fix 1: discovery budget, maxEditedFilesPerTurn, and escalationUnlocked persist across assistant turn_start roundtrips and reset only on next user prompt", async () => {
	await withTempDir(async (cwd) => {
		// Pin the pre-R2 1-file cap: this test's subject is state persistence across
		// turn_start, not the cap default (the R2 default of 2 has its own matrix).
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({ version: 1, delegation: { softFirstOffense: false, maxEditedFilesPerTurn: 1 } }),
		);
		const host = await startOrchestrator(cwd);
		// Security mode: discoveryBudget = 4
		await runPrompt(host, "Audit auth for security issues");

		assert.equal(await host.fire("tool_call", { toolName: "read", input: { path: "src/a.ts" } }), undefined);
		await host.fire("tool_result", { toolName: "read", input: { path: "src/a.ts" }, isError: false, content: [] });
		await host.fire("tool_call", { toolName: "read", input: { path: "src/b.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/b.ts" }, isError: false, content: [] });
		assert.equal(await host.fire("tool_call", { toolName: "grep", input: { pattern: "a" } }), undefined);
		assert.equal(await host.fire("tool_call", { toolName: "find", input: { pattern: "*.ts" } }), undefined);

		// Simulate assistant tool-call roundtrip firing turn_start without a new before_agent_start
		await host.fire("turn_start", { turnIndex: 1 });
		await host.fire("turn_start", { turnIndex: 2 });

		// Discovery budget MUST still be exhausted across turn_start iterations
		const fifthRead = (await host.fire("tool_call", { toolName: "read", input: { path: "src/c.ts" } })) as
			| { block?: boolean }
			| undefined;
		assert.equal(fifthRead?.block, true);

		// Edit 1 file, then fire another turn_start; 2nd file edit MUST still be blocked
		assert.equal(
			await host.fire("tool_call", { toolName: "edit", input: { path: "src/a.ts", oldText: "1", newText: "2" } }),
			undefined,
		);
		await host.fire("turn_start", { turnIndex: 3 });
		const secondFileEdit = (await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/b.ts", oldText: "1", newText: "2" },
		})) as { block?: boolean } | undefined;
		assert.equal(secondFileEdit?.block, true);

		// Unlock via 2 steers -> escalationUnlocked must persist across turn_start
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "r-persist",
			status: "running",
			at: Date.now(),
		});
		await host.fire("tool_call", { toolName: "subagent_interrupt", input: { id: "r-persist" } });
		await host.fire("tool_call", { toolName: "subagent_resume", input: { id: "r-persist", task: "retry" } });
		await host.fire("turn_start", { turnIndex: 4 });
		assert.equal(
			await host.fire("tool_call", { toolName: "write", input: { path: "src/c.ts", content: "export const c = 1;\n" } }),
			undefined,
		);

		// Next user prompt (before_agent_start) resets discovery, editedFilesThisTurn, and escalationUnlocked
		await runPrompt(host, "Implement another fix");
		assert.equal(await host.fire("tool_call", { toolName: "read", input: { path: "src/c.ts" } }), undefined);
		const relockedWrite = (await host.fire("tool_call", {
			toolName: "write",
			input: { path: "src/d.ts", content: R1_BIG_NEW },
		})) as { block?: boolean } | undefined;
		assert.equal(relockedWrite?.block, true);
	});
});

test("Fix 2a: agent_before_settle parks cleanly when waitForSubagents is enabled and a live run exists", async () => {
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				block: { waitForSubagents: true, openTodos: false, repeatedFailure: false, loops: false },
			}),
		);
		const branch: Record<string, unknown>[] = [];
		const host = await startOrchestrator(cwd, { branch });
		await runPrompt(host, "Implement change");

		// Dirty code edit arms delegation tests gate
		await host.fire("tool_call", { toolName: "read", input: { path: "src/app.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/app.ts" }, isError: false, content: [] });
		await host.fire("tool_call", { toolName: "edit", input: { path: "src/app.ts", oldText: "a", newText: "b" } });
		await host.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/app.ts", oldText: "a", newText: "b" },
			isError: false,
			content: [],
		});

		// Active live run starts
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "live-1",
			status: "running",
			at: Date.now(),
		});

		const boundary = await fireBoundary(host);
		assert.notEqual(boundary.continue, true);
		assert.equal(
			boundary.entries.some((e) => (e as { customType?: string }).customType === "orchestrator-delegation-gate"),
			false,
		);
	});
});

test("Fix 2b: verification.command passing on agent_before_settle satisfies delegation tests gate without contradictory block", async () => {
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				block: { openTodos: false, repeatedFailure: false, loops: false },
				verification: { command: "node --test" },
			}),
		);
		const branch: Record<string, unknown>[] = [
			{
				type: "message",
				id: "tc1",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "e1", name: "edit", arguments: { path: "src/app.ts" } }],
				},
			},
			{
				type: "message",
				id: "tr1",
				message: {
					role: "toolResult",
					toolCallId: "e1",
					toolName: "edit",
					isError: false,
					content: [{ type: "text", text: "ok" }],
				},
			},
		];
		const host = await startOrchestrator(cwd, {
			branch,
			exec: async () => ({ code: 0, stdout: "pass 4", stderr: "", killed: false, truncated: false }),
		});
		await runPrompt(host, "Fix bug");
		await host.fire("tool_call", { toolName: "read", input: { path: "src/app.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/app.ts" }, isError: false, content: [] });
		await host.fire("tool_call", { toolName: "edit", input: { path: "src/app.ts", oldText: "a", newText: "b" } });
		await host.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/app.ts", oldText: "a", newText: "b" },
			isError: false,
			content: [],
		});

		const boundary = await fireBoundary(host);
		const gateEntry = boundary.entries.find(
			(e) => (e as { customType?: string }).customType === "orchestrator-gate",
		) as { data?: { verification?: { status?: string } } } | undefined;
		assert.equal(gateEntry?.data?.verification?.status, "passed");
		assert.equal(
			boundary.entries.some((e) => (e as { customType?: string }).customType === "orchestrator-delegation-gate"),
			false,
		);
		for (const entry of boundary.entries) {
			branch.push(entry as Record<string, unknown>);
		}
		const secondBoundary = await fireBoundary(host);
		assert.notEqual(secondBoundary.continue, true);
	});
});

test("Fix 4: recordSteer tracks resumeOf lineage and rejects unknown run IDs", async () => {
	await withTempDir(async (cwd) => {
		await pinHardFirstOffense(cwd);
		const host = await startOrchestrator(cwd);
		await runPrompt(host, "Implement fix");
		await host.fire("tool_call", { toolName: "read", input: { path: "src/a.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/a.ts" }, isError: false, content: [] });

		// Unrecognized run IDs must NOT increment or unlock
		await host.fire("tool_call", { toolName: "subagent_resume", input: { id: "unknown-run", task: "continue" } });
		await host.fire("tool_call", { toolName: "subagent_interrupt", input: { id: "unknown-run" } });
		const blockedAfterUnknown = (await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/unread.ts", oldText: "a", newText: "b" },
		})) as { block?: boolean } | undefined;
		assert.equal(blockedAfterUnknown?.block, true);

		// Register run1, then mix subagent_resume + resumeOf lineage interrupt to unlock
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "run1",
			status: "running",
			at: Date.now(),
		});
		await host.fire("tool_call", { toolName: "subagent_resume", input: { id: "run1", task: "continue" } });
		host.pi.events.emit(ORCHESTRATION_EVENTS.runStarted, {
			runId: "run2",
			status: "running",
			resumeOf: "run1",
			at: Date.now(),
		});
		await host.fire("tool_call", { toolName: "subagent_interrupt", input: { id: "run2" } });
		assert.ok(host.notifications.some((n) => /unlocked/i.test(n.message)));

		const allowedAfterLineage = await host.fire("tool_call", {
			toolName: "write",
			input: { path: "src/new.ts", content: "export const x = 1;\n" },
		});
		assert.equal(allowedAfterLineage, undefined);
	});
});

test("Fix 5a: trusted project without .pi/orchestrator.json keeps explicit /gate override behavior without a model override tool", async () => {
	await withTempDir(async (cwd) => {
		const host = await startOrchestrator(cwd, { trusted: true });
		assert.equal(host.tools.has("orchestrator_override"), false);

		await runPrompt(host, "Implement fix");
		await host.fire("tool_call", { toolName: "read", input: { path: "src/a.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/a.ts" }, isError: false, content: [] });
		await host.fire("tool_call", { toolName: "edit", input: { path: "src/a.ts", oldText: "a", newText: "b" } });
		await host.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/a.ts", oldText: "a", newText: "b" },
			isError: false,
			content: [],
		});

		// Grant override -> allows blocked git commit and clears the overridden gate state
		await host.fire("input", { text: "/gate override skip commit gate once", source: "interactive" });
		assert.equal(
			await host.fire("tool_call", { toolName: "bash", input: { command: "git commit -m 'wip'" } }),
			undefined,
		);
		// Override cleared the dirty gate state -> subsequent read-only commit and settle pass
		assert.equal(
			await host.fire("tool_call", { toolName: "bash", input: { command: "git commit -m 'wip2'" } }),
			undefined,
		);
		const readOnlySettled = await fireBoundary(host);
		assert.notEqual(readOnlySettled.continue, true);

		// A new edit re-arms the gate -> commit and settle block again
		await host.fire("tool_call", { toolName: "edit", input: { path: "src/a.ts", oldText: "b", newText: "c" } });
		await host.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/a.ts", oldText: "b", newText: "c" },
			isError: false,
			content: [],
		});
		const reArmedCommit = (await host.fire("tool_call", {
			toolName: "bash",
			input: { command: "git commit -m 'wip3'" },
		})) as { block?: boolean } | undefined;
		assert.equal(reArmedCommit?.block, true);

		// Grant override -> allows blocked agent_before_settle and clears the overridden gate state
		await host.fire("input", { text: "/gate override skip settle gate once", source: "interactive" });
		const settled = await fireBoundary(host);
		assert.notEqual(settled.continue, true);
		const nextSettled = await fireBoundary(host);
		assert.notEqual(nextSettled.continue, true);
	});
});

test("Fix 5b: consuming orchestrator_override on a loop-breaker block does not skip a subsequent delegation settlement gate", async () => {
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				block: { loops: true, openTodos: false, repeatedFailure: false },
			}),
		);
		const branch: Record<string, unknown>[] = [];
		const host = await startOrchestrator(cwd, { trusted: true, branch });
		await runPrompt(host, "Investigate and fix");

		// Trigger loop-breaker with 2 identical failing read-only git status calls; 3rd call blocks
		for (let i = 0; i < 2; i += 1) {
			const call = { toolName: "bash", toolCallId: `loop-${i}`, input: { command: "git status" } };
			assert.equal(await host.fire("tool_call", call), undefined);
			await host.fire("tool_result", {
				...call,
				isError: true,
				content: [{ type: "text", text: "fatal: not a git repository" }],
			});
		}

		// 3rd call is blocked by loop breaker; grant override and let it run (consuming pendingOverride)
		const loopBlocked = (await host.fire("tool_call", {
			toolName: "bash",
			toolCallId: "loop-2",
			input: { command: "git status" },
		})) as { block?: boolean } | undefined;
		assert.equal(loopBlocked?.block, true);

		await host.fire("input", { text: "/gate override retry git status once", source: "interactive" });
		const loopOverridden = await host.fire("tool_call", {
			toolName: "bash",
			toolCallId: "loop-4",
			input: { command: "git status" },
		});
		assert.equal(loopOverridden, undefined);

		// Now make a dirty code edit -> delegation settlement gate MUST still block
		await host.fire("tool_call", { toolName: "read", input: { path: "src/app.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/app.ts" }, isError: false, content: [] });
		await host.fire("tool_call", { toolName: "edit", input: { path: "src/app.ts", oldText: "a", newText: "b" } });
		await host.fire("tool_result", {
			toolName: "edit",
			input: { path: "src/app.ts", oldText: "a", newText: "b" },
			isError: false,
			content: [],
		});

		const boundary = await fireBoundary(host);
		assert.equal(boundary.continue, true);
		assert.ok(
			boundary.entries.some((e) => (e as { customType?: string }).customType === "orchestrator-delegation-gate"),
		);
	});
});

test("Fix 5c: untrusted project with .pi/orchestrator.json and no pending gate does NOT register orchestrator_override", async () => {
	await withTempDir(async (cwd) => {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({ version: 1, block: { openTodos: true, loops: true } }),
		);
		const host = await startOrchestrator(cwd, { trusted: false });
		assert.equal(host.tools.has("orchestrator_override"), false);
		await runPrompt(host, "Hello");
		assert.equal(host.tools.has("orchestrator_override"), false);
	});
});

test("Fix 6: relative read and absolute edit for the same file resolve against cwd and count as 1 file", async () => {
	await withTempDir(async (cwd) => {
		// Pin the pre-R2 1-file cap: this test's subject is path normalization, not
		// the cap default (the R2 default of 2 has its own matrix).
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({ version: 1, delegation: { softFirstOffense: false, maxEditedFilesPerTurn: 1 } }),
		);
		const host = await startOrchestrator(cwd);
		await runPrompt(host, "Fix one file");

		await host.fire("tool_call", { toolName: "read", input: { path: "src/a.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/a.ts" }, isError: false, content: [] });

		// Editing absolute path of the same file must be ALLOWED
		const absEdit = await host.fire("tool_call", {
			toolName: "edit",
			input: { path: path.join(cwd, "src/a.ts"), oldText: "a", newText: "b" },
		});
		assert.equal(absEdit, undefined);

		// Editing relative path of the same file again counts as the same 1 file
		const relEdit = await host.fire("tool_call", {
			toolName: "edit",
			input: { path: "src/a.ts", oldText: "b", newText: "c" },
		});
		assert.equal(relEdit, undefined);

		// Reading & editing a distinct file in the same turn is still blocked (maxEditedFilesPerTurn = 1)
		await host.fire("tool_call", { toolName: "read", input: { path: "src/b.ts" } });
		await host.fire("tool_result", { toolName: "read", input: { path: "src/b.ts" }, isError: false, content: [] });
		const secondFile = (await host.fire("tool_call", {
			toolName: "edit",
			input: { path: path.join(cwd, "src/b.ts"), oldText: "x", newText: "y" },
		})) as { block?: boolean } | undefined;
		assert.equal(secondFile?.block, true);
	});
});

test("Fix 7: per-file lastEditAt ignores trailing doc edit and queued reviewer uses startedAt >= lastReviewEditAt", () => {
	const cfg = enforceConfig();

	// 7a: code edit at t=100, passing tests at t=200, doc edit at t=300 -> testsVerified stays true
	const s1 = createDelegationState();
	recordChildSettled(s1, cfg, {
		runId: "c1",
		status: "completed",
		role: "coder",
		startedAt: 50,
		finishedAt: 350,
		activitySummary: {
			editedFiles: [
				{ path: "src/app.ts", changedLines: 10, lastEditAt: 100 },
				{ path: "README.md", changedLines: 5, lastEditAt: 300 },
			],
			passedCommands: [{ command: "node --test", at: 200 }],
			lastEditAt: 300,
		},
	});
	assert.equal(s1.testsRequired, true);
	assert.equal(s1.testsVerified, true);

	// 7b: queued reviewer createdAt=50, code edit at t=100, startedAt=150, finishedAt=200 -> reviewVerified becomes true
	const s2 = createDelegationState();
	recordFileMutation(s2, cfg, "src/app.ts", 80, 100);
	assert.equal(s2.reviewRequired, true);
	assert.equal(s2.reviewVerified, false);

	recordChildSettled(s2, cfg, {
		runId: "rev-queued",
		status: "completed",
		role: "reviewer",
		startedAt: 150,
		finishedAt: 200,
		report: { status: "ok", summary: "ok", unresolved: [] },
	});
	assert.equal(s2.reviewVerified, true);
});

// --- Regression tests for code-review high-confidence fixes (1-4) ---------

test("Fix 1 (review): isSafeGitFetchArgs uses strict allowlist and blocks long-flag prefixes and mutating flags", () => {
	const allowed = [
		"git fetch",
		"git fetch origin",
		"git fetch origin dev",
		"git fetch origin refs/heads/dev",
		"git fetch --tags",
		"git fetch --all",
		"git fetch --dry-run origin",
		"git fetch -q origin dev",
		"git fetch -vt --no-tags origin",
		"git fetch --depth=1 origin dev",
		"git fetch --depth 1 origin dev",
		"git fetch --shallow-since=2026-01-01 origin",
		"git fetch --shallow-exclude v1.0.0 origin",
		"git fetch --deepen=2 origin",
		"git fetch --no-write-fetch-head --no-auto-gc --no-recurse-submodules origin",
		"git fetch --ipv4 --progress origin",
		"git fetch -- origin dev",
	];
	for (const cmd of allowed) {
		assert.equal(isReadOnlyBashAllowed(cmd), true, `expected allowed: ${cmd}`);
	}

	const denied = [
		'git fetch --upload-pac="id"',
		'git fetch --upload-pack="id" origin',
		"git fetch --forc origin",
		"git fetch --force origin",
		"git fetch --refma=refs/heads/*:refs/heads/*",
		"git fetch --refmap=refs/heads/*:refs/heads/*",
		"git fetch --prune-t",
		"git fetch --prune-tags",
		"git fetch --update-head-o origin",
		"git fetch --update-head-ok origin",
		"git fetch --set-upstream origin dev",
		"git fetch --server-option=x origin",
		"git fetch --all=1",
		"git fetch --depth -1",
		"git fetch --depth=a:b",
		"git fetch --depth",
		"git fetch -o foo origin",
		"git fetch -f origin",
		"git fetch -p",
		"git fetch -P",
		"git fetch -u origin dev",
		"git fetch -k origin",
		"git fetch -j 4 origin",
		"git fetch - origin",
		"git fetch origin dev:dev",
		"git fetch origin +refs/heads/*:refs/heads/*",
		"git fetch origin :branch",
		"git fetch -- origin dev:dev",
	];
	for (const cmd of denied) {
		assert.equal(isReadOnlyBashAllowed(cmd), false, `expected denied: ${cmd}`);
	}
});

test("Fix 2 (review): gh auth status blocks --show-token=..., prefixes, and short-flag clusters containing t", () => {
	const allowed = [
		"gh auth status",
		"gh auth status -a",
		"gh auth status --active",
		"gh auth status -h github.com",
		"gh auth status --hostname github.com",
		"gh auth status --hostname=github.com",
		"gh auth status -hhostWithT",
		"gh auth status -- --show-token",
	];
	for (const cmd of allowed) {
		assert.equal(isReadOnlyBashAllowed(cmd), true, `expected allowed: ${cmd}`);
	}

	const denied = [
		"gh auth status --show-token=true",
		"gh auth status --show-token=1",
		"gh auth status --show-token=false",
		"gh auth status --show-t",
		"gh auth status --show-token",
		"gh auth status -t",
		"gh auth status -at",
		"gh auth status -ta",
		"gh auth status -ath",
	];
	for (const cmd of denied) {
		assert.equal(isReadOnlyBashAllowed(cmd), false, `expected denied: ${cmd}`);
	}
});

test("Fix 3 (review): evaluateSubagentCall allows role + explicit provider/model only when allowExplicitModelOverride is true", () => {
	const state = createDelegationState();
	const cfg = enforceConfig();
	resetTurnState(state, classifyTurn("Continue the task after wake", cfg));
	assert.equal(state.promptHasModelMention, false);

	const coderInput: Record<string, unknown> = {
		role: "coder",
		provider: "example",
		model: "coding-model",
		task: "implement ticket",
	};

	const blockedDefault = evaluateSubagentCall(state, cfg, { ...coderInput });
	assert.equal(blockedDefault.allowed, false);
	assert.equal(blockedDefault.kind, "explicit-override");

	const blockedFalse = evaluateSubagentCall(state, cfg, { ...coderInput }, { allowExplicitModelOverride: false });
	assert.equal(blockedFalse.allowed, false);
	assert.equal(blockedFalse.kind, "explicit-override");

	const allowedOverride = evaluateSubagentCall(state, cfg, coderInput, { allowExplicitModelOverride: true });
	assert.equal(allowedOverride.allowed, true);
	assert.equal(allowedOverride.patches.length, 1);
	assert.equal(allowedOverride.patches[0]?.thinking, "high");
	assert.equal(allowedOverride.patches[0]?.provider, undefined);
	assert.equal(allowedOverride.patches[0]?.model, undefined);

	// Role with tools default still patches missing tools while preserving explicit provider/model
	const exploreInput: Record<string, unknown> = {
		role: "explore",
		provider: "example",
		model: "alternate-model",
		task: "triage",
	};
	const allowedExplore = evaluateSubagentCall(state, cfg, exploreInput, { allowExplicitModelOverride: true });
	assert.equal(allowedExplore.allowed, true);
	assert.deepEqual(allowedExplore.patches[0]?.tools, ["read", "grep", "find", "ls", "bash"]);
	assert.equal(allowedExplore.patches[0]?.thinking, "medium");
});

// --- Ticket #02: Mandatory role, resilient fan-out patching, fork gating ---

test("Ticket 02 (RB-2): enforce mode denies single and tasks[] subagent calls omitting role, while !direct, warn, and off allow them", async () => {
	const cfg = enforceConfig();
	const expectedRoles = Object.keys(cfg.roles).sort();

	// Pure unit checks in enforce mode (outside !direct)
	const enforceState = createDelegationState();
	resetTurnState(enforceState, classifyTurn("Implement feature", cfg));

	const singleMissing = evaluateSubagentCall(enforceState, cfg, { task: "find files" });
	assert.equal(singleMissing.allowed, false);
	assert.equal(singleMissing.patches.length, 0);
	for (const role of expectedRoles) {
		assert.match(singleMissing.reason ?? "", new RegExp(role), `reason must list valid role ${role}`);
	}

	const singleEmptyRole = evaluateSubagentCall(enforceState, cfg, { role: "   ", task: "find files" });
	assert.equal(singleEmptyRole.allowed, false);
	assert.equal(singleEmptyRole.patches.length, 0);
	for (const role of expectedRoles) {
		assert.match(singleEmptyRole.reason ?? "", new RegExp(role));
	}

	const fanoutInput: Record<string, unknown> = {
		tasks: [
			{ id: "s1", task: "a", role: "explore" },
			{ id: "s2", task: "b" },
		],
	};
	const fanoutMissing = evaluateSubagentCall(enforceState, cfg, fanoutInput);
	assert.equal(fanoutMissing.allowed, false);
	assert.equal(fanoutMissing.patches.length, 0);
	for (const role of expectedRoles) {
		assert.match(fanoutMissing.reason ?? "", new RegExp(role));
	}

	// !direct allows omitting role on both single and fan-out calls
	const directState = createDelegationState();
	resetTurnState(directState, classifyTurn("!direct Run subagents directly", cfg));
	assert.equal(evaluateSubagentCall(directState, cfg, { task: "find files" }).allowed, true);
	const directMixed = evaluateSubagentCall(directState, cfg, {
		tasks: [{ task: "a", role: "explore" }, { task: "b" }],
	});
	assert.equal(directMixed.allowed, true);
	assert.equal(directMixed.patches.length, 1);
	assert.equal(directMixed.patches[0]?.role, "explore");

	// warn and off modes allow omitting role (not blocked)
	for (const mode of ["warn", "off"] as const) {
		const modeCfg = { ...cfg, mode };
		const modeState = createDelegationState();
		resetTurnState(modeState, classifyTurn("Implement feature", modeCfg));
		assert.equal(evaluateSubagentCall(modeState, modeCfg, { task: "find files" }).allowed, true);
		const modeMixed = evaluateSubagentCall(modeState, modeCfg, {
			tasks: [{ task: "a", role: "explore" }, { task: "b" }],
		});
		assert.equal(modeMixed.allowed, true);
		assert.equal(modeMixed.patches.length, 1);
		assert.equal(modeMixed.patches[0]?.role, "explore");
	}

	// Runtime integration check via orchestrator tool_call hook
	await withTempDir(async (cwd) => {
		const host = await startOrchestrator(cwd);
		await runPrompt(host, "Implement feature");

		const blockedSingle = (await host.fire("tool_call", {
			toolName: "subagent",
			input: { task: "search code" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blockedSingle?.block, true);
		assert.match(blockedSingle?.reason ?? "", /explore/);

		const runtimeFanout: Record<string, unknown> = {
			tasks: [{ task: "a", role: "explore" }, { task: "b" }],
		};
		const blockedFanout = (await host.fire("tool_call", {
			toolName: "subagent",
			input: runtimeFanout,
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blockedFanout?.block, true);
		assert.match(blockedFanout?.reason ?? "", /coder/);
		// Blocked call must not mutate valid sibling entries
		const step0 = (runtimeFanout.tasks as Record<string, unknown>[])[0]!;
		assert.equal("provider" in step0, false);

		// Under !direct, runtime allows omitting role
		await runPrompt(host, "!direct search code");
		assert.equal(
			await host.fire("tool_call", { toolName: "subagent", input: { task: "search code" } }),
			undefined,
		);

		// Under warn and off modes, runtime allows omitting role
		await host.runCommand("delegation", "warn");
		await runPrompt(host, "Implement feature");
		assert.equal(
			await host.fire("tool_call", { toolName: "subagent", input: { task: "search code" } }),
			undefined,
		);

		await host.runCommand("delegation", "off");
		await runPrompt(host, "Implement feature");
		assert.equal(
			await host.fire("tool_call", { toolName: "subagent", input: { task: "search code" } }),
			undefined,
		);
	});
});

test("Ticket 02 (RB-2): warn and off modes preserve valid sibling patches in tasks[] alongside an unknown role, while enforce denies", async () => {
	const cfg = enforceConfig();

	// enforce mode still denies unknown role in tasks[]
	const enforceState = createDelegationState();
	resetTurnState(enforceState, classifyTurn("Implement feature", cfg));
	const enforceRes = evaluateSubagentCall(enforceState, cfg, {
		tasks: [
			{ task: "a", role: "explore" },
			{ task: "b", role: "wizard" },
		],
	});
	assert.equal(enforceRes.allowed, false);
	assert.equal(enforceRes.kind, "unknown-role");
	assert.equal(enforceRes.patches.length, 0);

	// warn and off modes allow and preserve valid sibling patches regardless of order
	for (const mode of ["warn", "off"] as const) {
		const modeCfg = { ...cfg, mode };
		const state = createDelegationState();
		resetTurnState(state, classifyTurn("Implement feature", modeCfg));

		// Unknown role BEFORE valid role
		const unknownFirst = evaluateSubagentCall(state, modeCfg, {
			tasks: [
				{ id: "s1", task: "magic", role: "wizard" },
				{ id: "s2", task: "search", role: "explore" },
			],
		});
		assert.equal(unknownFirst.allowed, true);
		assert.equal(unknownFirst.patches.length, 1);
		assert.equal(unknownFirst.patches[0]?.role, "explore");
		assert.equal(unknownFirst.patches[0]?.thinking, "medium");
		assert.deepEqual(unknownFirst.patches[0]?.tools, ["read", "grep", "find", "ls", "bash"]);
		if (mode === "warn") {
			assert.equal(unknownFirst.kind, "unknown-role");
			assert.match(unknownFirst.reason ?? "", /wizard/);
		} else {
			assert.equal(unknownFirst.kind, undefined);
			assert.equal(unknownFirst.reason, undefined);
			assert.deepEqual(unknownFirst.warnings, []);
		}

		// Valid role BEFORE unknown role
		const validFirst = evaluateSubagentCall(state, modeCfg, {
			tasks: [
				{ id: "s1", task: "search", role: "explore" },
				{ id: "s2", task: "magic", role: "wizard" },
			],
		});
		assert.equal(validFirst.allowed, true);
		assert.equal(validFirst.patches.length, 1);
		assert.equal(validFirst.patches[0]?.role, "explore");
		if (mode === "warn") {
			assert.equal(validFirst.kind, "unknown-role");
			assert.match(validFirst.reason ?? "", /wizard/);
		} else {
			assert.equal(validFirst.kind, undefined);
			assert.equal(validFirst.reason, undefined);
			assert.deepEqual(validFirst.warnings, []);
		}
	}

	// Runtime integration: warn mode surfaces warning AND patches valid sibling; off mode patches valid sibling
	await withTempDir(async (cwd) => {
		const host = await startOrchestrator(cwd);
		await host.runCommand("delegation", "warn");
		await runPrompt(host, "Implement feature");
		host.notifications.length = 0;

		const warnInput: Record<string, unknown> = {
			tasks: [
				{ id: "s1", task: "magic", role: "wizard" },
				{ id: "s2", task: "search", role: "explore" },
			],
		};
		assert.equal(await host.fire("tool_call", { toolName: "subagent", input: warnInput }), undefined);
		const warnTasks = warnInput.tasks as Record<string, unknown>[];
		assert.equal(warnTasks[1]?.provider, undefined);
		assert.equal(warnTasks[1]?.model, undefined);
		assert.equal(warnTasks[1]?.thinking, "medium");
		assert.deepEqual(warnTasks[1]?.tools, ["read", "grep", "find", "ls", "bash"]);
		assert.ok(host.notifications.some((n) => n.type === "warning" && /wizard/.test(n.message)));

		await host.runCommand("delegation", "off");
		await runPrompt(host, "Implement feature");
		const offInput: Record<string, unknown> = {
			tasks: [
				{ id: "s1", task: "search", role: "explore" },
				{ id: "s2", task: "magic", role: "wizard" },
			],
		};
		assert.equal(await host.fire("tool_call", { toolName: "subagent", input: offInput }), undefined);
		const offTasks = offInput.tasks as Record<string, unknown>[];
		assert.equal(offTasks[0]?.provider, undefined);
		assert.equal(offTasks[0]?.model, undefined);
		assert.equal(offTasks[0]?.thinking, "medium");
	});
});

test("Ticket 02 (RB-3): handoff: 'fork' is gated in enforce mode unless !direct or warn/off, while standalone and lineage remain allowed", async () => {
	const cfg = enforceConfig();
	const enforceState = createDelegationState();
	resetTurnState(enforceState, classifyTurn("Implement feature", cfg));

	// Single call with handoff: "fork" denied in enforce mode
	const singleFork = evaluateSubagentCall(enforceState, cfg, {
		role: "explore",
		task: "find files",
		handoff: "fork",
	});
	assert.equal(singleFork.allowed, false);
	assert.equal(singleFork.patches.length, 0);
	assert.match(singleFork.reason ?? "", /cold-cache|transcript/i);
	assert.match(singleFork.reason ?? "", /standalone/i);
	assert.match(singleFork.reason ?? "", /lineage/i);
	assert.match(singleFork.reason ?? "", /!direct/);

	// tasks[] entry with handoff: "fork" denied in enforce mode
	const fanoutFork = evaluateSubagentCall(enforceState, cfg, {
		tasks: [
			{ role: "explore", task: "search", handoff: "standalone" },
			{ role: "coder", task: "edit", handoff: "fork" },
		],
	});
	assert.equal(fanoutFork.allowed, false);
	assert.equal(fanoutFork.patches.length, 0);
	assert.match(fanoutFork.reason ?? "", /standalone/i);
	assert.match(fanoutFork.reason ?? "", /!direct/);

	// standalone, lineage, and omitted handoff remain allowed in enforce mode
	for (const handoff of [undefined, "standalone", "lineage"] as const) {
		const res = evaluateSubagentCall(enforceState, cfg, {
			role: "explore",
			task: "search",
			...(handoff !== undefined ? { handoff } : {}),
		});
		assert.equal(res.allowed, true, `expected handoff=${String(handoff)} to be allowed in enforce mode`);
		assert.equal(res.patches.length, 1);
	}

	// !direct allows handoff: "fork"
	const directState = createDelegationState();
	resetTurnState(directState, classifyTurn("!direct fork a worker", cfg));
	const directFork = evaluateSubagentCall(directState, cfg, {
		role: "explore",
		task: "search",
		handoff: "fork",
	});
	assert.equal(directFork.allowed, true);
	assert.equal(directFork.patches.length, 1);

	// warn and off modes allow handoff: "fork"
	for (const mode of ["warn", "off"] as const) {
		const modeCfg = { ...cfg, mode };
		const modeState = createDelegationState();
		resetTurnState(modeState, classifyTurn("Implement feature", modeCfg));
		const modeFork = evaluateSubagentCall(modeState, modeCfg, {
			role: "explore",
			task: "search",
			handoff: "fork",
		});
		assert.equal(modeFork.allowed, true);
		assert.equal(modeFork.patches.length, 1);
	}

	// Runtime integration check
	await withTempDir(async (cwd) => {
		const host = await startOrchestrator(cwd);
		await runPrompt(host, "Implement feature");

		const blocked = (await host.fire("tool_call", {
			toolName: "subagent",
			input: { role: "explore", task: "search", handoff: "fork" },
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(blocked?.block, true);
		assert.match(blocked?.reason ?? "", /standalone/i);

		const allowedLineage: Record<string, unknown> = { role: "explore", task: "search", handoff: "lineage" };
		assert.equal(await host.fire("tool_call", { toolName: "subagent", input: allowedLineage }), undefined);
		assert.equal(allowedLineage.thinking, "medium");

		await runPrompt(host, "!direct fork worker");
		const allowedDirect: Record<string, unknown> = { role: "explore", task: "search", handoff: "fork" };
		assert.equal(await host.fire("tool_call", { toolName: "subagent", input: allowedDirect }), undefined);
		assert.equal(allowedDirect.thinking, "medium");
	});
});

test("Ticket 06 (RB-4): formatDelegationSection is cache-stable per config and formatTurnDirective renders distinct per-mode directives across all 6 turn modes", () => {
	const cfg = enforceConfig();
	const modePrompts: Record<TurnMode, string> = {
		security: "Audit auth flow for XSS and SQL injection vulnerabilities",
		review: "Review the PR diff on this branch",
		debug: "Debug why the checkout test fails with a stack trace",
		implement: "Implement role-based routing in the orchestrator",
		"quick-fix": "Quick fix: fix typo in the header comment",
		qa: "How does the delegation runtime work?",
	};

	const renderedSections = new Set<string>();
	const modeDirectives = new Set<string>();

	for (const [expectedMode, prompt] of Object.entries(modePrompts) as [TurnMode, string][]) {
		const state = createDelegationState();
		resetTurnState(state, classifyTurn(prompt, cfg));
		assert.equal(state.turnMode, expectedMode);

		const section = formatDelegationSection(cfg);
		renderedSections.add(section);

		// Full Pragmatic Orchestrator persona & role split
		assert.match(section, /Pragmatic Orchestrator/i);
		assert.match(section, /Handle directly/i);
		assert.match(section, /Delegate by default/i);
		assert.match(section, /explore/i);
		assert.match(section, /research/i);
		assert.match(section, /coder/i);
		assert.match(section, /reviewer/i);
		assert.match(section, /security-reviewer/i);

		// Delegation rules + coder brief scoping & delegation-playbook pointer
		assert.match(section, /Pass `role` on `subagent`/i);
		assert.match(section, /self-contained briefs/i);
		assert.match(section, /delegation-playbook/);
		assert.match(section, /Parallelize/i);
		assert.match(section, /Steer/i);
		assert.match(section, /Verify \(`prove-it-works`\)/i);
		assert.match(section, /Override: route edit\/build via `subagent\(\{ role: "coder" \}\)`/);

		// Per-mode directive is rendered by formatTurnDirective (not in the cached section)
		assert.doesNotMatch(section, /^Mode:/m);
		const expectedBudget = cfg.discoveryBudgets[expectedMode];
		const directive = formatTurnDirective(state, cfg);
		assert.ok(
			directive.startsWith(`Mode: ${expectedMode} (direct discovery budget: ${expectedBudget}).`),
			`expected per-mode directive line for mode "${expectedMode}"`,
		);
		modeDirectives.add(directive);

		if (expectedMode === "security") {
			assert.match(directive, /security-reviewer/);
		} else if (expectedMode === "review") {
			assert.match(directive, /reviewer/);
			assert.match(directive, /explore/);
		} else if (expectedMode === "debug") {
			assert.match(directive, /explore/);
			assert.match(directive, /coder/);
		} else if (expectedMode === "implement") {
			assert.match(directive, /explore/);
			assert.match(directive, /coder/);
		} else if (expectedMode === "quick-fix") {
			assert.match(directive, /surgical/i);
			assert.match(directive, /coder/);
		} else if (expectedMode === "qa") {
			assert.match(directive, /small lookups/i);
			assert.match(directive, /explore/);
		}
	}

	assert.equal(modeDirectives.size, 6, "all 6 turn modes must render distinct directive sentences");
	assert.equal(renderedSections.size, 1, "formatDelegationSection must be byte-identical across all turn modes");

	// Also verify invariance across differing discoveryBudget and directBypass values
	const stateA = createDelegationState();
	stateA.turnMode = "implement";
	stateA.discoveryBudget = 4;
	stateA.directBypass = false;

	const stateB = createDelegationState();
	stateB.turnMode = "security";
	stateB.discoveryBudget = 99;
	stateB.directBypass = true;

	assert.equal(formatDelegationSection(cfg), formatDelegationSection(cfg));
	assert.doesNotMatch(formatDelegationSection(cfg), /!direct active/);
	assert.match(formatTurnDirective(stateB, cfg), /^Mode: security \(direct discovery budget: 99\)\./);
	assert.match(formatTurnDirective(stateB, cfg), /!direct active for this turn/);
	assert.doesNotMatch(formatTurnDirective(stateA, cfg), /!direct active/);
});


test("wave2-06: candidate adaptive guidance is opt-in via PI_HARNESS_ADAPTIVE=1, model-judged, cache-stable per config, and preserves roles/gates/caps", async () => {
	await withTempDir(async (root) => {
		const agentDir = path.join(root, "agent");
		const projectDir = path.join(root, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(path.join(projectDir, ".pi"), { recursive: true });

		const baseline = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.equal(baseline.config.adaptiveGuidance, false);
		for (const value of ["", "0", "true", "yes"]) {
			const off = readDelegationConfig(projectDir, {
				trusted: true,
				agentDir,
				env: { PI_HARNESS_ADAPTIVE: value },
			});
			assert.equal(
				off.config.adaptiveGuidance,
				false,
				`PI_HARNESS_ADAPTIVE=${JSON.stringify(value)} must not opt in`,
			);
		}
		const candidateRead = readDelegationConfig(projectDir, {
			trusted: true,
			agentDir,
			env: { PI_HARNESS_ADAPTIVE: "1" },
		});
		assert.equal(candidateRead.config.adaptiveGuidance, true);
		assert.equal(candidateRead.config.mode, "warn", "candidate must not change delegation mode");
		assert.equal(candidateRead.config.maxEditLines, 60);
		assert.equal(candidateRead.config.maxEditedFilesPerTurn, 3);
		assert.equal(candidateRead.config.reviewThresholdFiles, 3);
		assert.equal(candidateRead.config.reviewThresholdLines, 80);
	});

	const defaultCfg = enforceConfig();
	const adaptiveCfg = enforceConfig({ adaptiveGuidance: true });
	const defaultSection = formatDelegationSection(defaultCfg);
	const adaptiveSection = formatDelegationSection(adaptiveCfg);

	assert.match(defaultSection, /Delegate by default/i);
	assert.doesNotMatch(adaptiveSection, /Delegate by default|always delegate/i);
	assert.match(adaptiveSection, /Enforced guidance \(not optional strategy\)/);
	assert.match(adaptiveSection, /caps, discovery budgets, disabled roles, and review\/security gates stay enforced/i);
	assert.match(adaptiveSection, /direct work stays within caps with proportional verification/i);
	assert.match(adaptiveSection, /complex, multi-file, ambiguous, or high-risk work delegates/i);
	assert.match(adaptiveSection, /satisfies required review\/security/i);
	assert.doesNotMatch(adaptiveSection, /advisory only; you decide strategy|not a router or authority|model judgment decides/i);
	for (const role of ["explore", "research", "oracle", "coder", "reviewer", "security-reviewer"]) {
		assert.match(adaptiveSection, new RegExp(role));
	}
	assert.match(adaptiveSection, /Pass `role` on `subagent`/);
	assert.match(adaptiveSection, /Verify \(`prove-it-works`\)/);
	assert.match(adaptiveSection, /subagent\(\{ role: "coder" \}\)/);
	assert.match(adaptiveSection, /Enforcement active/);
	assert.doesNotMatch(adaptiveSection, /Direct-first preference|Escape: `!direct`|`\/delegation direct`/);
	const adaptiveWarnSection = formatDelegationSection({ ...adaptiveCfg, mode: "warn" });
	assert.match(adaptiveWarnSection, /Model-judged guidance \(advisory only; you decide strategy\)/);
	assert.match(adaptiveWarnSection, /not a router or authority/i);
	assert.match(adaptiveWarnSection, /simple, known-file, typo, or QA/i);
	assert.match(adaptiveWarnSection, /proportional verification/i);
	assert.match(adaptiveWarnSection, /complex, multi-file, ambiguous, or high-risk/i);
	assert.match(adaptiveWarnSection, /planning, delegation, and independent review\/security/i);
	assert.match(adaptiveWarnSection, /Direct-first preference \(advisory\):\*\* Prefer working directly when capable; delegate only for concrete benefit/);
	assert.match(adaptiveWarnSection, /Escape: `!direct`/);
	assert.notEqual(adaptiveWarnSection, adaptiveSection);
	assert.notEqual(adaptiveSection, defaultSection);
	assert.match(adaptiveWarnSection, /^## Pragmatic Orchestrator Delegation \(warn\)/m);
	assert.match(formatDelegationSection({ ...adaptiveCfg, mode: "off" }), /^## Pragmatic Orchestrator Delegation \(off\)/m);

	const modePrompts: Record<TurnMode, string> = {
		security: "Audit auth flow for XSS and SQL injection vulnerabilities",
		review: "Review the PR diff on this branch",
		debug: "Debug why the checkout test fails with a stack trace",
		implement: "Implement role-based routing in the orchestrator",
		"quick-fix": "Quick fix: fix typo in the header comment",
		qa: "How does the delegation runtime work?",
	};
	const renderedAdaptive = new Set<string>();
	const modeDirectives = new Set<string>();
	for (const [expectedMode, prompt] of Object.entries(modePrompts) as [TurnMode, string][]) {
		const state = createDelegationState();
		resetTurnState(state, classifyTurn(prompt, adaptiveCfg));
		assert.equal(state.turnMode, expectedMode);
		renderedAdaptive.add(formatDelegationSection(adaptiveCfg));
		const expectedBudget = adaptiveCfg.discoveryBudgets[expectedMode];
		const directive = formatTurnDirective(state, adaptiveCfg);
		assert.ok(
			directive.startsWith(
				`Mode: ${expectedMode} (direct discovery budget: ${expectedBudget}; adaptive enforce — caps, gates, and role rules apply).`,
			),
			`expected adaptive enforce directive prefix for mode "${expectedMode}", got ${directive}`,
		);
		const warnState = createDelegationState();
		resetTurnState(warnState, classifyTurn(prompt, { ...adaptiveCfg, mode: "warn" }));
		assert.ok(
			formatTurnDirective(warnState, { ...adaptiveCfg, mode: "warn" }).startsWith(
				`Mode: ${expectedMode} (direct discovery budget: ${expectedBudget}; advisory only — model judgment decides).`,
			),
		);
		modeDirectives.add(directive);
	}
	assert.equal(renderedAdaptive.size, 1, "adaptive section must be byte-identical across all turn modes");
	assert.equal(modeDirectives.size, 6, "all 6 adaptive mode directives must remain distinct");
	assert.equal(formatDelegationSection(adaptiveCfg), adaptiveSection);

	const directState = createDelegationState();
	resetTurnState(directState, classifyTurn("!direct Implement a new helper", adaptiveCfg));
	assert.equal(directState.directBypass, true);
	assert.match(formatTurnDirective(directState, adaptiveCfg), /!direct active for this turn/);

	const reviewerDisabledCfg = enforceConfig({
		adaptiveGuidance: true,
		roles: {
			...adaptiveCfg.roles,
			reviewer: { ...adaptiveCfg.roles.reviewer!, enabled: false },
		},
	});
	const reviewerDisabledSection = formatDelegationSection(reviewerDisabledCfg);
	assert.match(reviewerDisabledSection, /Disabled roles: reviewer/);
	assert.doesNotMatch(reviewerDisabledSection, /Delegate by default/i);
	const reviewState = createDelegationState();
	resetTurnState(reviewState, classifyTurn("Review the PR diff on this branch", reviewerDisabledCfg));
	assert.match(formatTurnDirective(reviewState, reviewerDisabledCfg), /role "reviewer" is disabled/);
});

function fullPromptHash(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

test("wave21-01: adaptive warn renders direct-first advisory guidance without forced coder override or unlock text across all modes, roles, bypass, and late appended sections", () => {
	const enabledCfg: DelegationConfig = {
		...DEFAULT_DELEGATION_CONFIG,
		mode: "warn",
		adaptiveGuidance: true,
	};
	const disabledCfg: DelegationConfig = {
		...enabledCfg,
		roles: Object.fromEntries(
			Object.entries(enabledCfg.roles).map(([name, spec]) => [
				name,
				{ ...spec, enabled: false },
			]),
		),
	};
	const modePrompts: Record<TurnMode, string> = {
		qa: "How does the delegation runtime work?",
		debug: "Debug why the checkout test fails with a stack trace",
		review: "Review the PR diff on this branch",
		implement: "Implement role-based routing in the orchestrator",
		"quick-fix": "Quick fix: fix typo in the header comment",
		security: "Audit auth flow for XSS and SQL injection vulnerabilities",
	};
	const lateAppended = [
		"## Late appended section\nlate appended section marker: progress remains visible",
		'<context-delta delta-id="late-progress" sequence="9" base-structure-version="1" kind="progress">\n{"source":"late","text":"late context-delta marker"}\n</context-delta>',
	];
	const staticSkills = formatCompactSkillsForPrompt([
		{
			name: "tdd",
			description: "Test-first changes. Use when changing behavior.",
			filePath: "/tmp/example/skills/tdd/SKILL.md",
			disableModelInvocation: false,
		},
		{
			name: "implement",
			description: "User-invoked implementation workflow.",
			filePath: "/tmp/example/skills/implement/SKILL.md",
			disableModelInvocation: true,
		},
	]);
	const stalePhrasePattern =
		/Delegate by default|always delegate|Override: route edit\/build|direct parent editing unlocks|\bunlock(?:s|ed|ing)?\b/i;

	const configs = { enabled: enabledCfg, disabled: disabledCfg } as const;
	const rendered = new Set<string>();
	const staticSectionsByConfig = new Map<string, Set<string>>();
	const prefixHashesByConfig = new Map<string, Set<string>>();
	const staticPromptByKey = new Map<string, string>();

	for (const [roleState, config] of Object.entries(configs)) {
		const sections = new Set<string>();
		const prefixes = new Set<string>();
		for (const [mode, basePrompt] of Object.entries(modePrompts) as [TurnMode, string][]) {
			for (const bypass of [false, true]) {
				const input = bypass ? `!direct ${basePrompt}` : basePrompt;
				const state = createDelegationState();
				resetTurnState(state, classifyTurn(input, config));
				assert.equal(state.turnMode, mode);
				assert.equal(state.directBypass, bypass);

				const section = formatDelegationSection(config);
				const directive = formatTurnDirective(state, config);
				const basePromptText = `BASE SYSTEM PROMPT\n\n## Static skills\n${staticSkills}`;
				const fullPrompt = [basePromptText, section, directive, ...lateAppended].join("\n\n");
				const key = `${roleState}:${mode}:${bypass ? "direct" : "normal"}`;
				const prior = staticPromptByKey.get(key);
				if (prior !== undefined) assert.equal(fullPrompt, prior, `full rendered prompt must be stable for ${key}`);
				staticPromptByKey.set(key, fullPrompt);
				sections.add(section);
				prefixes.add(fullPromptHash(`${basePromptText}\n\n${section}`));
				rendered.add(fullPrompt);

				assert.match(fullPrompt, /Direct-first preference \(advisory\):\*\* Prefer working directly when capable; delegate only for concrete benefit/);
				assert.doesNotMatch(fullPrompt, /may go direct/i);
				assert.match(fullPrompt, /Model-judged guidance \(advisory only; you decide strategy\)/);
				assert.match(fullPrompt, /Simple, known-file, typo, or QA work can be direct with proportional verification/i);
				assert.match(fullPrompt, /Complex, multi-file, ambiguous, or high-risk work: consider planning, delegation, and independent review\/security/i);
				assert.doesNotMatch(fullPrompt, stalePhrasePattern, `stale guidance phrase remained for ${key}`);
				assert.doesNotMatch(fullPrompt, /route edit\/build via/i);
				assert.match(fullPrompt, /Verify \(`prove-it-works`\)/);
				assert.match(fullPrompt, /orchestrator_record_review/);
				assert.match(fullPrompt, /security-reviewer/);
				assert.match(fullPrompt, /late appended section marker/);
				assert.match(fullPrompt, /late context-delta marker/);
				assert.ok(
					fullPrompt.startsWith(`Mode: ${mode} `) === false,
					"directive remains a late line, not the static prefix",
				);
				assert.match(
					directive,
					new RegExp(`^Mode: ${mode} \\(direct discovery budget: ${config.discoveryBudgets[mode]}; advisory only — model judgment decides\\)\\.`),
				);
				if (bypass) {
					assert.match(fullPrompt, /!direct active for this turn\./);
				} else {
					assert.doesNotMatch(fullPrompt, /!direct active for this turn\./);
				}
				if (roleState === "enabled") {
					assert.match(section, /^\*\*Configured roles:\*\* explore, research, oracle, coder, reviewer, security-reviewer/m);
					assert.doesNotMatch(section, /Disabled roles:/);
				} else {
					assert.match(section, /Disabled roles: coder, explore, oracle, research, reviewer, security-reviewer/);
					assert.match(section, /tests\/lint\/build directly via `bash`/);
					assert.doesNotMatch(section, /tests\/lint\/build need `coder`|tests\/lint\/build require `coder`/);
					if (mode === "security") assert.match(fullPrompt, /role "security-reviewer" is disabled/);
					if (mode === "review") assert.match(fullPrompt, /role "reviewer" is disabled/);
					if (mode === "debug" || mode === "implement" || mode === "quick-fix") {
						assert.match(fullPrompt, /role "coder" is disabled/);
					}
				}
			}
		}
		assert.equal(sections.size, 1, `adaptive section must be byte-identical across ${roleState} config turns`);
		assert.equal(prefixes.size, 1, `static rendered prefix hash must be byte-identical across ${roleState} config turns`);
		staticSectionsByConfig.set(roleState, sections);
		prefixHashesByConfig.set(roleState, prefixes);
	}
	assert.equal(rendered.size, 24, "all six modes x two role states x bypass states must render distinctly");
	for (const config of Object.values(configs)) {
		assert.equal(formatDelegationSection(config), formatAdaptiveDelegationSection(config));
	}
	assert.equal(staticSectionsByConfig.get("enabled")?.size, 1);
	assert.equal(prefixHashesByConfig.get("enabled")?.size, 1);

	// Explicit default/enforce/off/direct semantics remain intact.
	const defaultCfg: DelegationConfig = { ...DEFAULT_DELEGATION_CONFIG, mode: "warn", adaptiveGuidance: false };
	const defaultSection = formatDelegationSection(defaultCfg);
	assert.match(defaultSection, /Delegate by default/);
	assert.match(defaultSection, /Override: route edit\/build via `subagent\(\{ role: "coder" \}\)`/);
	assert.match(defaultSection, /direct parent editing unlocks/);
	assert.doesNotMatch(defaultSection, /Model-judged guidance/);
	const adaptiveEnforceDisabled = formatDelegationSection({ ...disabledCfg, mode: "enforce" });
	assert.match(adaptiveEnforceDisabled, /^## Pragmatic Orchestrator Delegation \(enforce\)/m);
	assert.match(adaptiveEnforceDisabled, /Enforcement active/);
	assert.match(adaptiveEnforceDisabled, /Enforced guidance \(not optional strategy\)/);
	assert.doesNotMatch(
		adaptiveEnforceDisabled,
		/advisory only; you decide strategy|not a router or authority|model judgment decides/i,
	);
	assert.doesNotMatch(adaptiveEnforceDisabled, /Direct-first preference|Prefer working directly|Escape: `!direct`|`\/delegation direct`/);
	assert.match(adaptiveEnforceDisabled, /Disabled gate-critical roles in enforce mode \(coder, reviewer, security-reviewer\)/);
	const adaptiveOff = formatDelegationSection({ ...enabledCfg, mode: "off" });
	assert.match(adaptiveOff, /^## Pragmatic Orchestrator Delegation \(off\)/m);
	assert.match(adaptiveOff, /Escape: `!direct`/);
});

test("wave21-02: adaptive skills and delegation guidance are capability-aware, bounded, and keep required checks reachable", () => {
	const adaptiveCfg: DelegationConfig = {
		...DEFAULT_DELEGATION_CONFIG,
		mode: "warn",
		adaptiveGuidance: true,
	};
	const section = formatDelegationSection(adaptiveCfg);

	assert.match(section, /\/skill:<name>/);
	assert.match(section, /never read (?:their|locked|user-only)/i);
	assert.match(section, /read-only roles[^\n]*no shell test\/build\/mutation/i);
	assert.match(section, /tests\/lint\/build proportional to risk/);
	assert.match(section, /reproduction, test, review, or security verification/i);
	assert.match(section, /avoid duplicate discovery\/report/i);
	assert.match(section, /orchestrator_record_review/);
	assert.match(section, /security-reviewer/);
	assert.match(section, /Details: \/delegation/);
	assert.ok(
		section.length <= MAX_ADAPTIVE_DELEGATION_SECTION_CHARS,
		`adaptive section must stay bounded, got ${section.length}`,
	);

	const skills = [
		{
			name: "tdd",
			description: "Test-first changes. Use when changing behavior.",
			filePath: "/tmp/example/skills/tdd/SKILL.md",
			disableModelInvocation: false,
		},
		{
			name: "implement",
			description: "User-invoked implementation workflow.",
			filePath: "/tmp/example/skills/implement/SKILL.md",
			disableModelInvocation: true,
		},
	];
	const compactSkills = formatCompactSkillsForPrompt(skills);
	assert.match(compactSkills, /read only the listed model-invoked skill file/i);
	assert.match(compactSkills, /\/skill:<name>/);
	assert.match(compactSkills, /never read their files/i);
	assert.doesNotMatch(compactSkills, /locked/);
	assert.doesNotMatch(compactSkills, /skills\/implement/);
	assert.ok(compactSkills.length < 700, `compact skills guidance must stay bounded, got ${compactSkills.length}`);

	const defaultStatus = formatDelegationStatus(createDelegationState(), adaptiveCfg);
	assert.match(defaultStatus, /- coder:.*thinking=high/);
	assert.match(defaultStatus, /- explore:.*tools=read,grep,find,ls,bash/);
	assert.ok(defaultStatus.length <= MAX_DELEGATION_STATUS_CHARS);

	const hugeCfg: DelegationConfig = {
		...DEFAULT_DELEGATION_CONFIG,
		roles: {
			...DEFAULT_DELEGATION_CONFIG.roles,
			"huge-role": {
				provider: "example-provider",
				model: "example-model",
				thinking: "medium",
				tools: Array.from({ length: 50 }, (_, index) => `tool-${index}`),
				description: `Huge description ${"x".repeat(20_000)}`,
				enabled: true,
				configuredByUser: true,
			},
		},
	};
	const hugeStatus = formatDelegationStatus(createDelegationState(), hugeCfg);
	assert.ok(
		hugeStatus.length <= MAX_DELEGATION_STATUS_CHARS,
		`on-demand delegation detail must be bounded, got ${hugeStatus.length}`,
	);
	assert.match(hugeStatus, /truncated/i);
	assert.match(hugeStatus, /- huge-role:/);

	const hugeAdaptiveSection = formatDelegationSection({ ...hugeCfg, adaptiveGuidance: true });
	assert.ok(
		hugeAdaptiveSection.length <= MAX_ADAPTIVE_DELEGATION_SECTION_CHARS,
		`adaptive section must stay bounded for large custom configs, got ${hugeAdaptiveSection.length}`,
	);

	const prefixHash = fullPromptHash(section);
	const modes: TurnMode[] = ["qa", "debug", "review", "implement", "quick-fix", "security"];
	for (const mode of modes) {
		for (const directBypass of [false, true]) {
			const state = createDelegationState();
			const prompt = modePromptsForWave21[mode];
			resetTurnState(
				state,
				classifyTurn(directBypass ? `!direct ${prompt}` : prompt, adaptiveCfg),
			);
			assert.equal(state.turnMode, mode);
			state.discoveryCount += 3;
			state.directBypass = directBypass;
			formatTurnDirective(state, adaptiveCfg);
			assert.equal(fullPromptHash(formatDelegationSection(adaptiveCfg)), prefixHash);
		}
	}
});

test("wave21 follow-up: full renders keep direct preference, disabled-role truthfulness, enforce distinction, and mandatory checks under huge config", () => {
	const warnCfg: DelegationConfig = { ...DEFAULT_DELEGATION_CONFIG, mode: "warn", adaptiveGuidance: true };
	const disabledCoderCfg: DelegationConfig = {
		...warnCfg,
		roles: {
			...warnCfg.roles,
			coder: { ...warnCfg.roles.coder!, enabled: false },
		},
	};
	const customCfg: DelegationConfig = {
		...warnCfg,
		roles: {
			...warnCfg.roles,
			coder: { ...warnCfg.roles.coder!, thinking: "low", tools: ["read"], description: "Custom coder description" },
			reviewer: { ...warnCfg.roles.reviewer!, thinking: "low", enabled: false },
		},
	};
	const hugeRole = `huge-role-${"z".repeat(500)}`;
	const hugeCfg: DelegationConfig = {
		...warnCfg,
		directPrefix: `!direct-${"x".repeat(500)}`,
		exemptExtensions: Array.from({ length: 200 }, (_, index) => `.ext${index}`),
		maxEditLines: 9_999_999_999_999_999,
		maxEditedFilesPerTurn: 9_999_999_999_999_999,
		reviewThresholdFiles: 9_999_999_999_999_999,
		reviewThresholdLines: 9_999_999_999_999_999,
		steerUnlockThreshold: 9_999_999_999_999_999,
		roles: {
			...Object.fromEntries(
				Object.entries(warnCfg.roles).map(([name, spec]) => [
					name,
					{
						...spec,
						thinking: `custom-thinking-${"t".repeat(200)}`,
						tools: Array.from({ length: 100 }, (_, index) => `tool-${index}`),
						description: "d".repeat(20_000),
					},
				]),
			),
			[hugeRole]: {
				...warnCfg.roles.explore!,
				enabled: true,
				configuredByUser: true,
				description: "huge custom role",
			},
		},
	};
	const hugeDisabledCfg: DelegationConfig = {
		...hugeCfg,
		roles: Object.fromEntries(
			Object.entries(hugeCfg.roles).map(([name, spec]) => [name, { ...spec, enabled: false }]),
		),
	};
	const enforceDisabledCfg: DelegationConfig = { ...hugeDisabledCfg, mode: "enforce" };
	const configs = { warnCfg, disabledCoderCfg, customCfg, hugeCfg, hugeDisabledCfg, enforceDisabledCfg };
	const lateAppended = [
		"## Late appended section\nlate follow-up marker",
		'<context-delta delta-id="late-followup" sequence="7" base-structure-version="1" kind="progress">\n{"source":"late","text":"late follow-up delta marker"}\n</context-delta>',
	];
	const staticSkills = formatCompactSkillsForPrompt([
		{
			name: "tdd",
			description: "Test-first changes.",
			filePath: "/tmp/followup/skills/tdd/SKILL.md",
			disableModelInvocation: false,
		},
	]);
	const requiredPhrases = [
		"Verify (`prove-it-works`)",
		"keep necessary reproduction, test, review, or security verification",
		"orchestrator_record_review",
		"security-reviewer",
		"/skill:<name>",
		"Details: /delegation",
	];
	for (const [name, config] of Object.entries(configs)) {
		for (const mode of Object.keys(modePromptsForWave21) as TurnMode[]) {
			const state = createDelegationState();
			resetTurnState(state, classifyTurn(modePromptsForWave21[mode], config));
			assert.equal(state.turnMode, mode);
			const section = formatDelegationSection(config);
			const directive = formatTurnDirective(state, config);
			const fullPrompt = [`BASE PROMPT\n${staticSkills}`, section, directive, ...lateAppended].join("\n\n");
			assert.equal(fullPrompt, [`BASE PROMPT\n${staticSkills}`, formatDelegationSection(config), formatTurnDirective(state, config), ...lateAppended].join("\n\n"), `full render stable for ${name}/${mode}`);
			assert.ok(section.length <= MAX_ADAPTIVE_DELEGATION_SECTION_CHARS, `${name} section bounded: ${section.length}`);
			assert.match(fullPrompt, /late follow-up marker/);
			assert.match(fullPrompt, /late follow-up delta marker/);
			assert.doesNotMatch(fullPrompt, /may go direct/i);
			for (const phrase of requiredPhrases) assert.ok(section.includes(phrase), `${name}/${mode} missing mandatory phrase: ${phrase}`);
			assert.doesNotMatch(section, /thinking=(?:low|medium|high)|tools=\[|coder`:\s*tdd|reviewer`:\s*review-change|security-reviewer`:\s*interrogate/);
			if (name === "enforceDisabledCfg") {
				assert.match(section, /Enforcement active/);
				assert.match(section, /Enforced guidance \(not optional strategy\)/);
				assert.match(section, /caps, discovery budgets, disabled roles, and review\/security gates stay enforced/i);
				assert.doesNotMatch(
					fullPrompt,
					/advisory only; you decide strategy|not a router or authority|advisory only — model judgment decides|model judgment decides/i,
				);
				assert.doesNotMatch(section, /Direct-first preference|Prefer working directly|Escape: `!direct`|`\/delegation direct`/);
				assert.doesNotMatch(fullPrompt, /Escape: `!direct`|`\/delegation direct`/);
				assert.match(directive, /adaptive enforce — caps, gates, and role rules apply/);
				assert.doesNotMatch(directive, /advisory only — model judgment decides/);
				assert.match(section, /Disabled gate-critical roles in enforce mode \(coder, reviewer, security-reviewer\)/);
			} else {
				assert.match(section, /Direct-first preference \(advisory\):\*\* Prefer working directly when capable; delegate only for concrete benefit/);
				assert.match(directive, /advisory only — model judgment decides/);
				assert.doesNotMatch(section, /tests\/lint\/build need `coder`|tests\/lint\/build require `coder`/);
			}
		}
	}
	assert.match(formatDelegationSection(disabledCoderCfg), /tests\/lint\/build directly via `bash`/);
	assert.match(formatDelegationSection(customCfg), /Details: \/delegation/);
	assert.ok(formatDelegationSection(hugeCfg).length < MAX_ADAPTIVE_DELEGATION_SECTION_CHARS, "huge config must not hit the global clamp");
	assert.ok(formatDelegationSection(hugeDisabledCfg).length < MAX_ADAPTIVE_DELEGATION_SECTION_CHARS);
	assert.doesNotMatch(formatDelegationSection(hugeCfg), /adaptive delegation guidance truncated/);
	// Disabled-role notes and bypass suffixes stay bounded with a huge custom directPrefix.
	const hugePrefixState = createDelegationState();
	resetTurnState(hugePrefixState, classifyTurn("Implement large custom prefix", hugeDisabledCfg));
	const hugePrefixDirective = formatTurnDirective(hugePrefixState, hugeDisabledCfg);
	assert.ok(hugePrefixDirective.length < 600, `huge directPrefix leaked into directive (${hugePrefixDirective.length} chars)`);
	assert.doesNotMatch(hugePrefixDirective, /x{100}/);
	resetTurnState(hugePrefixState, classifyTurn("Implement large custom prefix", hugeDisabledCfg));
	hugePrefixState.directBypass = true;
	const hugePrefixBypassDirective = formatTurnDirective(hugePrefixState, hugeDisabledCfg);
	assert.ok(hugePrefixBypassDirective.length < 700, `huge directPrefix leaked into bypass directive (${hugePrefixBypassDirective.length} chars)`);
	assert.doesNotMatch(hugePrefixBypassDirective, /x{100}/);
	assert.match(hugePrefixBypassDirective, /!direct-.* active for this turn\./);
});

const modePromptsForWave21: Record<TurnMode, string> = {
	qa: "How does the delegation runtime work?",
	debug: "Debug why the checkout test fails with a stack trace",
	review: "Review the PR diff on this branch",
	implement: "Implement role-based routing in the orchestrator",
	"quick-fix": "Quick fix: fix typo in the header comment",
	security: "Audit auth flow for XSS and SQL injection vulnerabilities",
};

test("wave21-01 enforce: full rendered adaptive enforce prompts keep enforcement authority across six modes, roles, bypass and late sections", () => {
	const enabledCfg: DelegationConfig = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce", adaptiveGuidance: true };
	const disabledCfg: DelegationConfig = {
		...enabledCfg,
		roles: Object.fromEntries(
			Object.entries(enabledCfg.roles).map(([name, spec]) => [name, { ...spec, enabled: false }]),
		),
	};
	const lateAppended = [
		"## Late appended enforce section\nlate appended enforce marker",
		'<context-delta delta-id="late-enforce" sequence="5" base-structure-version="1" kind="progress">\n{"source":"late","text":"late context-delta enforce marker"}\n</context-delta>',
	];
	const staticSkills = formatCompactSkillsForPrompt([
		{
			name: "tdd",
			description: "Test-first changes. Use when changing behavior.",
			filePath: "/tmp/enforce/skills/tdd/SKILL.md",
			disableModelInvocation: false,
		},
		{
			name: "implement",
			description: "User-invoked implementation workflow.",
			filePath: "/tmp/enforce/skills/implement/SKILL.md",
			disableModelInvocation: true,
		},
	]);
	const stalePhrasePattern =
		/Delegate by default|always delegate|Override: route edit\/build|direct parent editing unlocks|\bunlock(?:s|ed|ing)?\b/i;
	const advisoryPattern =
		/advisory only; you decide strategy|Not a router or authority|advisory only — model judgment decides|model judgment decides/i;
	const basePromptText = `BASE SYSTEM PROMPT\n\n## Static skills\n${staticSkills}`;
	const rendered = new Set<string>();
	const configs = { enabled: enabledCfg, disabled: disabledCfg } as const;

	for (const [roleState, config] of Object.entries(configs)) {
		const sections = new Set<string>();
		const prefixes = new Set<string>();
		for (const [mode, basePrompt] of Object.entries(modePromptsForWave21) as [TurnMode, string][]) {
			for (const bypass of [false, true]) {
				const state = createDelegationState();
				resetTurnState(state, classifyTurn(bypass ? `!direct ${basePrompt}` : basePrompt, config));
				assert.equal(state.turnMode, mode);
				assert.equal(state.directBypass, bypass);

				const section = formatDelegationSection(config);
				const directive = formatTurnDirective(state, config);
				const fullPrompt = [basePromptText, section, directive, ...lateAppended].join("\n\n");
				const key = `${roleState}:${mode}:${bypass ? "direct" : "normal"}`;
				assert.equal(section, formatDelegationSection(config), `enforce section must be stable for ${key}`);
				assert.equal(directive, formatTurnDirective(state, config), `enforce directive must be stable for ${key}`);
				sections.add(section);
				prefixes.add(fullPromptHash(`${basePromptText}\n\n${section}`));
				rendered.add(fullPrompt);

				assert.match(fullPrompt, /Enforcement active/);
				assert.match(fullPrompt, /Enforced guidance \(not optional strategy\)/);
				assert.match(fullPrompt, /caps, discovery budgets, disabled roles, and review\/security gates stay enforced/i);
				assert.doesNotMatch(fullPrompt, advisoryPattern, `advisory language remained in enforce full render ${key}`);
				assert.doesNotMatch(fullPrompt, /Direct-first preference|Prefer working directly|Escape: `!direct`|`\/delegation direct`/);
				assert.doesNotMatch(fullPrompt, stalePhrasePattern, `stale guidance phrase remained for ${key}`);
				assert.doesNotMatch(fullPrompt, /may go direct/i);
				assert.match(fullPrompt, /Verify \(`prove-it-works`\)/);
				assert.match(fullPrompt, /orchestrator_record_review/);
				assert.match(fullPrompt, /security-reviewer/);
				assert.match(fullPrompt, /\/skill:<name>/);
				assert.match(fullPrompt, /late appended enforce marker/);
				assert.match(fullPrompt, /late context-delta enforce marker/);
				assert.match(
					directive,
					new RegExp(
						`^Mode: ${mode} \\(direct discovery budget: ${config.discoveryBudgets[mode]}; adaptive enforce — caps, gates, and role rules apply\\)\\.`,
					),
				);
				if (bypass) assert.match(fullPrompt, /!direct active for this turn\./);
				else assert.doesNotMatch(fullPrompt, /!direct active for this turn\./);
				if (roleState === "enabled") {
					assert.doesNotMatch(section, /Disabled roles:/);
					assert.doesNotMatch(section, /Disabled gate-critical roles/);
				} else {
					assert.match(section, /Disabled roles: coder, explore, oracle, research, reviewer, security-reviewer/);
					assert.match(
						section,
						/Disabled gate-critical roles in enforce mode \(coder, reviewer, security-reviewer\)/,
					);
					if (mode === "security") assert.match(fullPrompt, /role "security-reviewer" is disabled/);
					if (mode === "review") assert.match(fullPrompt, /role "reviewer" is disabled/);
					if (mode === "debug" || mode === "implement" || mode === "quick-fix") {
						assert.match(fullPrompt, /role "coder" is disabled/);
					}
				}
			}
		}
		assert.equal(sections.size, 1, `enforce section must be byte-identical across ${roleState} config turns`);
		assert.equal(prefixes.size, 1, `enforce rendered prefix hash must be byte-identical across ${roleState} config turns`);
	}
	assert.equal(rendered.size, 24, "all six modes x two role states x bypass states must render distinctly under enforce");
});

test("wave5-09 standalone R9: adaptive guidance includes compact advisory proportionality without forced delegation", () => {
	const warnCfg: DelegationConfig = { ...DEFAULT_DELEGATION_CONFIG, mode: "warn", adaptiveGuidance: true };
	const section = formatDelegationSection(warnCfg);

	// Concise workflow proportionality guidance is advisory and preserves safety gates.
	assert.match(section, /Comments\/docs: direct\./);
	assert.match(section, /Bounded bug: diagnosing-bugs\/tdd\/prove-it-works\./);
	assert.match(section, /Persisted format: blast-radius\/design; disjoint delegation optional\./);
	assert.match(section, /Sensitive: security-reviewer required\./);
	assert.match(section, /Reassess; simplify as risk falls\./);
	assert.doesNotMatch(section, /always delegate|must delegate|Delegate by default|classifier selects workflow is authority/i);
	assert.doesNotMatch(section, /for larger edits\/review\/security/);
	assert.match(section, /delegate only for concrete benefit \(e\.g\. `subagent\(\{ role: "coder" \}\)` for edits\)/);
	assert.match(section, /`orchestrator_workspace`\/`orchestrator_reserve` cross-session only\./);
	assert.ok(section.length <= MAX_ADAPTIVE_DELEGATION_SECTION_CHARS);

	const disabledSection = formatDelegationSection({
		...warnCfg,
		roles: {
			...warnCfg.roles,
			coder: { ...warnCfg.roles.coder!, enabled: false },
			reviewer: { ...warnCfg.roles.reviewer!, enabled: false },
			"security-reviewer": { ...warnCfg.roles["security-reviewer"]!, enabled: false },
		},
	});
	assert.equal((disabledSection.match(/\/gate override <reason>/g) ?? []).length, 3, "disabled roles keep valid /gate override <reason> syntax");
	assert.ok(disabledSection.length <= MAX_ADAPTIVE_DELEGATION_SECTION_CHARS);

	// Advisory sentence is omitted under enforce, while off stays advisory.
	assert.match(formatDelegationSection({ ...warnCfg, mode: "off" }), /Comments\/docs: direct\./);
	const enforceSection = formatDelegationSection({ ...warnCfg, mode: "enforce" });
	assert.match(enforceSection, /Enforced guidance \(not optional strategy\)/);
	assert.doesNotMatch(enforceSection, /Comments\/docs: direct\./);

	// Reassessment lowers the advisory turn mode/budget without rewriting static guidance.
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement persisted format migration across modules", warnCfg));
	assert.equal(state.turnMode, "implement");
	const reassessed = reclassifyTurn(state, warnCfg, classifyTurn("Quick fix: typo in comment", warnCfg));
	assert.equal(reassessed.changed, true);
	assert.equal(state.turnMode, "quick-fix");
	assert.match(
		formatTurnDirective(state, warnCfg),
		/^Mode: quick-fix \(direct discovery budget: \d+; advisory only — model judgment decides\)\./,
	);
	assert.equal(formatDelegationSection(warnCfg), section);
});

// --- Ticket #07: main-model recordMainModelReview & unconditional post-review dirty reset ---

test("Ticket 07 (RB-6): recordMainModelReview validates inputs, enforces inspection precondition, and applies verdict rules", () => {
	const cfg = enforceConfig();
	assert.equal(RECORD_REVIEW_TOOL, "orchestrator_record_review");
	assert.deepEqual(MAIN_REVIEW_VERDICTS, ["pass", "accepted_with_notes", "fail"]);

	const state = createDelegationState();
	recordFileMutation(state, cfg, "src/a.ts", 40, 100, undefined, { source: "child" });
	recordFileMutation(state, cfg, "src/b.ts", 40, 110, undefined, { source: "child" });
	assert.equal(state.reviewRequired, true);
	assert.equal(state.reviewVerified, false);

	// Validation errors
	assert.equal(recordMainModelReview(state, null, 120).ok, false);
	assert.equal(recordMainModelReview(state, { verdict: "unknown", scope: "a", summary: "b" }, 120).ok, false);
	assert.equal(recordMainModelReview(state, { verdict: "pass", scope: "   ", summary: "clean" }, 120).ok, false);
	assert.equal(recordMainModelReview(state, { verdict: "pass", scope: "src/", summary: "  " }, 120).ok, false);
	assert.equal(
		recordMainModelReview(state, { verdict: "pass", scope: "src/", summary: "clean", inspectedPaths: [""] }, 120).ok,
		false,
	);

	// Missing inspection (lastReviewInspectionAt === 0) rejected
	const noInspect = recordMainModelReview(state, { verdict: "pass", scope: "src/a.ts", summary: "clean" }, 120);
	assert.equal(noInspect.ok, false);
	assert.match(noInspect.error ?? "", /inspect|git diff|read/i);
	assert.equal(state.reviewVerified, false);

	// Stale inspection (lastReviewInspectionAt < lastReviewEditAt) rejected
	recordReviewInspection(state, 105);
	const staleInspect = recordMainModelReview(state, { verdict: "pass", scope: "src/a.ts", summary: "clean" }, 120);
	assert.equal(staleInspect.ok, false);
	assert.equal(state.reviewVerified, false);

	// Fresh inspection + "fail" leaves reviewVerified = false and records lastMainReview
	recordReviewInspection(state, 115);
	const failRes = recordMainModelReview(
		state,
		{ verdict: "fail", scope: "src/a.ts, src/b.ts", summary: "Bug in b.ts", inspectedPaths: ["src/a.ts"] },
		125,
	);
	assert.equal(failRes.ok, true);
	assert.equal(state.reviewVerified, false);
	assert.equal(state.lastMainReview?.verdict, "fail");
	assert.equal(state.lastMainReview?.recordedAt, 125);

	// Fresh inspection + "pass" sets reviewVerified = true
	const passRes = recordMainModelReview(
		state,
		{ verdict: "pass", scope: "src/a.ts, src/b.ts", summary: "Clean", inspectedPaths: ["src/a.ts", "src/b.ts"] },
		130,
	);
	assert.equal(passRes.ok, true);
	assert.equal(state.reviewVerified, true);
	assert.equal(state.lastMainReview?.verdict, "pass");
	assert.deepEqual(state.lastMainReview?.inspectedPaths, ["src/a.ts", "src/b.ts"]);

	// "accepted_with_notes" also sets reviewVerified = true
	state.reviewVerified = false;
	const notesRes = recordMainModelReview(
		state,
		{ verdict: "accepted_with_notes", scope: "src/", summary: "Accepted with minor nit" },
		135,
	);
	assert.equal(notesRes.ok, true);
	assert.equal(state.reviewVerified, true);
	assert.equal(state.lastMainReview?.verdict, "accepted_with_notes");
});

test("Ticket 07 (RB-6): unconditional post-review dirty reset clears reviewVerified on tiny review-eligible edits while ignoring .md edits", () => {
	const cfg = enforceConfig();

	assert.equal(isReviewFile("src/a.ts", cfg), true);
	assert.equal(isReviewFile("package.json", cfg), true);
	assert.equal(isReviewFile("README.md", cfg), false);

	// Small single edit when reviewRequired was false must NOT arm reviewRequired
	const smallState = createDelegationState();
	recordFileMutation(smallState, cfg, "src/small.ts", 1, 100);
	assert.equal(smallState.reviewRequired, false);
	assert.equal(smallState.reviewVerified, false);
	assert.equal(smallState.lastReviewEditAt, 100);

	// After reviewRequired = true & reviewVerified = true, a 1-file 1-line edit resets reviewVerified
	const state = createDelegationState();
	recordFileMutation(state, cfg, "src/a.ts", 40, 100, undefined, { source: "child" });
	recordFileMutation(state, cfg, "src/b.ts", 40, 110, undefined, { source: "child" });
	recordReviewInspection(state, 120);
	assert.equal(recordMainModelReview(state, { verdict: "pass", scope: "a+b", summary: "ok" }, 125).ok, true);
	assert.equal(state.reviewRequired, true);
	assert.equal(state.reviewVerified, true);

	// Doc-only .md edit does NOT clear reviewVerified
	recordFileMutation(state, cfg, "README.md", 5, 130);
	assert.equal(state.reviewVerified, true);
	assert.equal(state.lastReviewEditAt, 110);

	// 1-file, 1-line edit to a review-eligible file clears reviewVerified unconditionally & keeps reviewRequired = true
	recordFileMutation(state, cfg, "src/c.ts", 1, 140);
	assert.equal(state.reviewRequired, true);
	assert.equal(state.reviewVerified, false);
	assert.equal(state.lastReviewEditAt, 140);
	assert.deepEqual(evaluateCompletionGate(state, cfg).pending, ["tests", "code-review"]);

	// Even when dirty counters are below threshold while reviewRequired was already true,
	// a 1-file, 1-line review-eligible edit unconditionally clears reviewVerified.
	const belowThresholdState = createDelegationState();
	belowThresholdState.reviewRequired = true;
	belowThresholdState.reviewVerified = true;
	belowThresholdState.lastReviewEditAt = 100;
	recordFileMutation(belowThresholdState, cfg, "src/tiny.ts", 1, 200);
	assert.equal(belowThresholdState.reviewRequired, true);
	assert.equal(belowThresholdState.reviewVerified, false);
	assert.equal(belowThresholdState.lastReviewEditAt, 200);
});

test("Ticket 07 (RB-6): isReviewInspectionBashCommand accepts diff/file git inspection and rejects non-inspection commands", () => {
	for (const cmd of [
		"git diff",
		"git diff --stat",
		"git --no-pager -C /repo show HEAD",
		"git status --porcelain",
		"git log -p -n 2 | head -n 40",
		"gh pr diff 12",
		"rtk git diff --stat",
		"rtk git diff --stat | head",
	]) {
		assert.equal(isReviewInspectionBashCommand(cmd), true, `expected inspection command: ${cmd}`);
	}

	for (const cmd of [
		"ls -la",
		"wc -l src/a.ts",
		"git branch -a",
		"git rev-parse HEAD",
		"git fetch origin",
		"node --test",
		"git diff && rm -rf /",
		"git diff --output=/tmp/x",
		"rtk ls -la",
		"rtk git diff && rm -rf /",
	]) {
		assert.equal(isReviewInspectionBashCommand(cmd), false, `expected non-inspection command: ${cmd}`);
	}
});

// --- Read-only bash block explanation & prompt guidance --------------------

test("explainReadOnlyBashBlock names compound/subshell/redirect constructs and routes read-only commands to explore/split", () => {
	const compound = explainReadOnlyBashBlock("ls -la && (ls -la docs 2>/dev/null || true)");
	assert.match(compound, /&&/);
	assert.match(compound, /subshell/i);
	assert.match(compound, /redirect/i);
	assert.match(compound, /\|\|/);
	assert.match(compound, /split/i);
	assert.match(compound, /explore/);
	assert.doesNotMatch(compound, /role:\s*'coder'/);

	const semi = explainReadOnlyBashBlock("git status; wc -l README.md");
	assert.match(semi, /;/);
	assert.match(semi, /split/i);
	assert.match(semi, /explore/);

	const redirect = explainReadOnlyBashBlock("git diff > /tmp/diff.patch");
	assert.match(redirect, /redirect/i);
	assert.match(redirect, />/);
	assert.match(redirect, /explore/);

	const cmdSubst = explainReadOnlyBashBlock('git log "$(whoami)"');
	assert.match(cmdSubst, /\$\(\.\.\.\)/);
	assert.match(cmdSubst, /explore/);

	const backtick = explainReadOnlyBashBlock("ls `pwd`");
	assert.match(backtick, /backtick/i);
	assert.match(backtick, /explore/);

	const newline = explainReadOnlyBashBlock("ls -la\nwc -l a.ts");
	assert.match(newline, /newline/i);
	assert.match(newline, /explore/);

	const ghCompound = explainReadOnlyBashBlock("gh pr view 55 && gh pr diff 55");
	assert.match(ghCompound, /&&/);
	assert.match(ghCompound, /explore/);

	const worktreeCompound = explainReadOnlyBashBlock("git worktree list && git status");
	assert.match(worktreeCompound, /&&/);
	assert.match(worktreeCompound, /split/i);
	assert.match(worktreeCompound, /explore/);
	assert.doesNotMatch(worktreeCompound, /role:\s*'coder'/);
});

test("explainReadOnlyBashBlock names unsupported pipe sinks and suggests filtering/explore rather than coder", () => {
	const gitLsFilesPipe = explainReadOnlyBashBlock("git ls-files | grep -iE 'pe[-_]?hc'");
	assert.match(gitLsFilesPipe, /\| grep/);
	assert.match(gitLsFilesPipe, /head.*tail.*wc.*cat/i);
	assert.match(gitLsFilesPipe, /codemode|filter/i);
	assert.match(gitLsFilesPipe, /explore/);
	assert.doesNotMatch(gitLsFilesPipe, /role:\s*'coder'/);

	const gitLogPipe = explainReadOnlyBashBlock("git log -n 10 | grep foo");
	assert.match(gitLogPipe, /\| grep/);
	assert.match(gitLogPipe, /head.*tail.*wc.*cat/i);
	assert.match(gitLogPipe, /without the pipe|filter|split/i);
	assert.match(gitLogPipe, /explore/);
	assert.doesNotMatch(gitLogPipe, /role:\s*'coder'/);

	const multiBadPipe = explainReadOnlyBashBlock("ls -la | sed -n '1,5p' | awk '{print $1}'");
	assert.match(multiBadPipe, /\| sed/);
	assert.match(multiBadPipe, /\| awk/);
	assert.match(multiBadPipe, /explore/);

	const gitTagPipe = explainReadOnlyBashBlock("git tag --sort=-v:refname | grep v1");
	assert.match(gitTagPipe, /\| grep/);
	assert.match(gitTagPipe, /head.*tail.*wc.*cat/i);
	assert.match(gitTagPipe, /without the pipe|filter|split/i);
	assert.match(gitTagPipe, /explore/);
	assert.doesNotMatch(gitTagPipe, /role:\s*'coder'/);
});

test("explainReadOnlyBashBlock routes read-only search/inspection commands to direct tools/explore and mutating/test commands to coder", () => {
	for (const cmd of [
		"git ls-files",
		"git --no-pager -C /repo ls-files '*.ts'",
		"git ls-files | head -n 20",
		"grep -rn foo src/",
		"rg -n foo src/",
		"find . -name '*.ts'",
		"cat package.json",
		"head -n 20 package.json",
		"tail -n 20 package.json",
	]) {
		const msg = explainReadOnlyBashBlock(cmd);
		assert.match(msg, /read|grep|find|ls/i, `expected tool hint for "${cmd}"`);
		assert.match(msg, /explore/, `expected explore suggestion for "${cmd}"`);
		assert.doesNotMatch(msg, /role:\s*'coder'/, `must not misroute "${cmd}" to coder`);
	}

	for (const cmd of [
		"npm test",
		"pytest",
		"git push",
		"git push origin dev",
		"rm -rf /tmp/scratch",
		"node --test",
		"git branch -D feature",
		"git diff --output=/tmp/out.diff",
		"find . -name '*.tmp' -delete",
		"cat a.txt > b.txt",
		"git tag -d v1 | head",
		"git worktree add x && git status",
	]) {
		const msg = explainReadOnlyBashBlock(cmd);
		assert.match(msg, /coder/, `expected coder routing for "${cmd}"`);
		assert.doesNotMatch(msg, /explore/, `must not misroute "${cmd}" to explore`);
	}
});

test("formatDelegationSection in enforce mode allows direct parent bash without the read-only shell restriction list", () => {
	const section = formatDelegationSection(enforceConfig());
	assert.match(section, /running `bash` directly/i);
	assert.match(section, /test\/lint\/build/i);
	assert.match(section, /commit\/push\/PR gated/i);
	assert.doesNotMatch(section, /single simple commands only/i);
	assert.match(section, /explore/);
});

test("formatDelegationSection separates worktrees from orchestrator_reserve and delegates wait/codemode/edit-retry guidance to delegation-playbook", () => {
	const section = formatDelegationSection(enforceConfig());
	assert.ok(section.length <= 2350, `formatDelegationSection must be <= 2350 chars, got ${section.length}`);
	assert.match(section, /worktree/i);
	assert.match(section, /orchestrator_workspace|orchestrator_reserve/);
	assert.match(section, /cross-session/i);
	assert.match(section, /delegation-playbook/);

	const playbook = readFileSync(new URL("../../../../skills/delegation-playbook/SKILL.md", import.meta.url), "utf8");
	assert.match(playbook, /timeoutMs/);
	assert.match(playbook, /600_000|600000/);
	assert.match(playbook, /JSON\.stringify/);
	assert.match(playbook, /read.*before retrying|read the target/i);
});

test("formatDelegationSection aligns security-reviewer, role baseline skills, domain skills, and prove-it-works", () => {
	const section = formatDelegationSection(enforceConfig());
	assert.match(section, /security-reviewer.*concurrency.*redaction.*data-migration.*interrogate/i);
	assert.match(section, /Role baselines already mount core skills/i);
	assert.match(section, /skills: \[\.\.\.\]/);
	assert.match(section, /idempotent-operations/);
	assert.match(section, /prove-it-works/);
	assert.match(section, /route high-risk diffs to `security-reviewer`/i);
	const fiveCategoryMatches = section.match(/auth,\s*security,\s*concurrency,\s*redaction,\s*(?:and|or)\s*data-migration/gi) ?? [];
	assert.equal(fiveCategoryMatches.length, 1, "five-category security-reviewer criteria should appear only once");
});

test("evaluateDiscovery and isSubagentArtifactRead accept single string or readonly string[] subagentArtifactRoot", () => {
	const cwd = "/tmp/repo-root";
	const canonicalRoot = "/tmp/agent-dir/subagents";
	const legacyRoot = "/tmp/agent-dir/tmux-subagents";
	const canonicalReport = `${canonicalRoot}/sess-1/run-1/report.md`;
	const legacyReport = `${legacyRoot}/sess-0/run-0/report.md`;
	const repoFile = `${cwd}/src/index.ts`;

	assert.equal(isSubagentArtifactRead("read", { path: canonicalReport }, cwd, canonicalRoot), true);
	assert.equal(isSubagentArtifactRead("read", { path: legacyReport }, cwd, canonicalRoot), false);
	assert.equal(isSubagentArtifactRead("read", { path: canonicalReport }, cwd, [canonicalRoot, legacyRoot]), true);
	assert.equal(isSubagentArtifactRead("read", { path: legacyReport }, cwd, [canonicalRoot, legacyRoot]), true);
	assert.equal(isSubagentArtifactRead("read", { path: repoFile }, cwd, [canonicalRoot, legacyRoot]), false);
	assert.equal(isSubagentArtifactRead("read", { path: repoFile }, cwd, ["   ", "\t"]), false);

	const state = createDelegationState("implement", DEFAULT_DELEGATION_CONFIG);
	const r1 = evaluateDiscovery(state, DEFAULT_DELEGATION_CONFIG, "read", {
		input: { path: canonicalReport },
		cwd,
		subagentArtifactRoot: [canonicalRoot, legacyRoot],
	});
	const r2 = evaluateDiscovery(state, DEFAULT_DELEGATION_CONFIG, "read", {
		input: { path: legacyReport },
		cwd,
		subagentArtifactRoot: [canonicalRoot, legacyRoot],
	});
	assert.equal(r1.allowed, true);
	assert.equal(r2.allowed, true);
	assert.equal(state.discoveryCount, 0, "artifact reads against either root must not consume discovery budget");

	const r3 = evaluateDiscovery(state, DEFAULT_DELEGATION_CONFIG, "read", {
		input: { path: repoFile },
		cwd,
		subagentArtifactRoot: [canonicalRoot, legacyRoot],
	});
	assert.equal(r3.allowed, true);
	assert.equal(state.discoveryCount, 1, "non-artifact repo read must consume discovery budget");
});

test("ROLE_BASELINE_SKILLS in subagent/index.ts stays in parity with Delegation Rule 2 in formatDelegationSection", () => {
	const subagentSource = readFileSync(new URL("../../subagent/worker-options.ts", import.meta.url), "utf8");
	const match = subagentSource.match(
		/const ROLE_BASELINE_SKILLS:\s*Readonly<Record<string,\s*readonly string\[\]>>\s*=\s*(\{[\s\S]*?\n\});/,
	);
	assert.ok(match, "ROLE_BASELINE_SKILLS constant must exist in .pi/extensions/subagent/worker-options.ts");
	const baselineMap = new Function(`return (${match[1]});`)() as Record<string, readonly string[]>;

	const section = formatDelegationSection(enforceConfig());
	const rule2Match = section.match(/Role baselines already mount core skills \(([^)]+)\)/);
	assert.ok(rule2Match, "Delegation Rule 2 must list role baseline skills in formatDelegationSection");
	const rule2Summary = rule2Match[1]!;

	const actualMap: Record<string, string[]> = {};
	for (const part of rule2Summary.split(", ")) {
		const entryMatch = part.match(/^`([^`]+)`:\s*(.+)$/);
		assert.ok(entryMatch, `Unexpected Delegation Rule 2 entry format: ${part}`);
		const [, role, skillList] = entryMatch;
		const parsedSkills = skillList!.split("/").map((token) => {
			const skillMatch = token.match(/^`([^`]+)`$/);
			assert.ok(skillMatch, `Unexpected skill token in Delegation Rule 2 for ${role}: ${token}`);
			return skillMatch[1]!;
		});
		assert.equal(actualMap[role!], undefined, `Duplicate role ${role} in Delegation Rule 2`);
		actualMap[role!] = parsedSkills;
	}

	const expectedMap: Record<string, string[]> = {};
	for (const [role, skills] of Object.entries(baselineMap)) {
		if (skills.length > 0) {
			expectedMap[role] = [...skills];
		}
	}

	assert.deepEqual(
		actualMap,
		expectedMap,
		"Delegation Rule 2 role-to-skills mapping must exactly match non-empty entries in ROLE_BASELINE_SKILLS",
	);
});

// --- Worklog T04: self-review thresholds & cross-family reviewer model override ---

test("Worklog T04: DelegationConfig defaults and parses selfReviewMaxFiles, selfReviewMaxLines, and selfReviewBlockedPatterns", async () => {
	assert.equal(DEFAULT_DELEGATION_CONFIG.selfReviewMaxFiles, 3);
	assert.equal(DEFAULT_DELEGATION_CONFIG.selfReviewMaxLines, 150);
	assert.deepEqual(DEFAULT_DELEGATION_CONFIG.selfReviewBlockedPatterns, [
		"**/auth/**",
		"**/auth",
		"**/auth.*",
		"**/auth-*",
		"**/auth-*/**",
		"**/auth_*",
		"**/auth_*/**",
		"**/*-auth*",
		"**/*-auth*/**",
		"**/*_auth*",
		"**/*_auth*/**",
		"**/oauth*",
		"**/oauth*/**",
		"**/*security*",
		"**/*security*/**",
		"**/*crypto*",
		"**/*crypto*/**",
		"**/*policy*",
		"**/*policy*/**",
		"**/*credentials*",
		"**/*credentials*/**",
		"**/migrations/**",
		"**/.github/workflows/**",
	]);

	await withTempDir(async (root) => {
		const agentDir = path.join(root, "agent");
		const projectDir = path.join(root, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(path.join(projectDir, ".pi"), { recursive: true });
		await writeFile(
			path.join(projectDir, ".pi", "orchestrator.json"),
			JSON.stringify({
				delegation: {
					selfReviewMaxFiles: 5,
					selfReviewMaxLines: 250,
					selfReviewBlockedPatterns: ["**/billing/**"],
				},
			}),
		);
		const trusted = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.equal(trusted.config.selfReviewMaxFiles, 5);
		assert.equal(trusted.config.selfReviewMaxLines, 250);
		assert.deepEqual(trusted.config.selfReviewBlockedPatterns, ["**/billing/**"]);

		await writeFile(
			path.join(projectDir, ".pi", "orchestrator.json"),
			JSON.stringify({
				delegation: {
					selfReviewMaxFiles: -1,
					selfReviewMaxLines: "bad",
					selfReviewBlockedPatterns: "not-an-array",
				},
			}),
		);
		const invalid = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.equal(invalid.config.selfReviewMaxFiles, 3);
		assert.equal(invalid.config.selfReviewMaxLines, 150);
		assert.match(invalid.warnings.join(" "), /selfReviewMaxFiles/);
		assert.match(invalid.warnings.join(" "), /selfReviewMaxLines/);
		assert.match(invalid.warnings.join(" "), /selfReviewBlockedPatterns/);
	});
});

test("Worklog T04: recordMainModelReview keeps small low-risk diffs working and rejects >selfReviewMaxFiles, >selfReviewMaxLines, blocked patterns, and security mode", () => {
	const cfg = DEFAULT_DELEGATION_CONFIG;

	// 1. Small/low-risk diff within thresholds (2 files, 50 lines) succeeds
	const small = createDelegationState("implement", cfg);
	recordFileMutation(small, cfg, "src/a.ts", 25, 100);
	recordFileMutation(small, cfg, "src/b.ts", 25, 110);
	recordReviewInspection(small, 120);
	const smallRes = recordMainModelReview(
		small,
		{ verdict: "pass", scope: "src/a.ts, src/b.ts", summary: "Clean" },
		125,
		cfg,
	);
	assert.equal(smallRes.ok, true);
	assert.equal(small.reviewVerified, true);

	// 2. Exceeding selfReviewMaxFiles (> 3) is rejected
	const tooManyFiles = createDelegationState("implement", cfg);
	for (let i = 1; i <= 4; i++) {
		recordFileMutation(tooManyFiles, cfg, `src/f${i}.ts`, 5, 100 + i);
	}
	recordReviewInspection(tooManyFiles, 120);
	const filesRes = recordMainModelReview(
		tooManyFiles,
		{ verdict: "pass", scope: "4 files", summary: "Clean" },
		125,
		cfg,
	);
	assert.equal(filesRes.ok, false);
	assert.match(filesRes.error ?? "", /reviewer/i);
	assert.match(filesRes.error ?? "", /\/gate override/);
	assert.equal(tooManyFiles.reviewVerified, false);

	// 3. Exceeding selfReviewMaxLines (> 150) is rejected
	const tooManyLines = createDelegationState("implement", cfg);
	recordFileMutation(tooManyLines, cfg, "src/big.ts", 151, 100);
	recordReviewInspection(tooManyLines, 120);
	const linesRes = recordMainModelReview(
		tooManyLines,
		{ verdict: "pass", scope: "src/big.ts", summary: "Clean" },
		125,
		cfg,
	);
	assert.equal(linesRes.ok, false);
	assert.match(linesRes.error ?? "", /reviewer/i);
	assert.match(linesRes.error ?? "", /\/gate override/);
	assert.equal(tooManyLines.reviewVerified, false);

	// 4. Matching selfReviewBlockedPatterns is rejected
	const blockedPaths = [
		"src/auth/login.ts",
		"lib/security/tokens.ts",
		"src/crypto/hash.ts",
		"config/credentials.json",
		"src/policy.ts",
		"db/migrations/001.sql",
		".github/workflows/ci.yml",
	];
	for (const blockedPath of blockedPaths) {
		const blockedState = createDelegationState("implement", cfg);
		recordFileMutation(blockedState, cfg, blockedPath, 5, 100);
		recordReviewInspection(blockedState, 120);
		const res = recordMainModelReview(
			blockedState,
			{ verdict: "pass", scope: blockedPath, summary: "Clean" },
			125,
			cfg,
		);
		assert.equal(res.ok, false, `Expected ${blockedPath} to be rejected for self-review`);
		assert.match(res.error ?? "", /security-reviewer/i);
		assert.match(res.error ?? "", /\/gate override/);
		assert.equal(blockedState.reviewVerified, false);
	}

	// 5. Security turn mode is rejected even for a tiny non-blocked diff
	const securityState = createDelegationState();
	securityState.turnMode = "security";
	recordFileMutation(securityState, cfg, "src/util.ts", 3, 100);
	recordReviewInspection(securityState, 120);
	const secRes = recordMainModelReview(
		securityState,
		{ verdict: "pass", scope: "src/util.ts", summary: "Clean" },
		125,
		cfg,
	);
	assert.equal(secRes.ok, false);
	assert.match(secRes.error ?? "", /security-reviewer/i);
	assert.match(secRes.error ?? "", /\/gate override/);
	assert.equal(securityState.reviewVerified, false);
});

test("Worklog T04: configuring model on reviewer or security-reviewer defaults inheritModel to false unless inheritModel: true is set", async () => {
	await withTempDir(async (root) => {
		const agentDir = path.join(root, "agent");
		const projectDir = path.join(root, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(path.join(projectDir, ".pi"), { recursive: true });
		await writeFile(
			path.join(projectDir, ".pi", "orchestrator.json"),
			JSON.stringify({
				delegation: {
					roles: {
						reviewer: {
							provider: "example-anthropic",
							model: "previous-frontier-model",
						},
						"security-reviewer": {
							model: "previous-frontier-model",
						},
					},
				},
			}),
		);

		const read = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.equal(read.config.roles.reviewer?.inheritModel, false);
		assert.equal(read.config.roles.reviewer?.provider, "example-anthropic");
		assert.equal(read.config.roles.reviewer?.model, "previous-frontier-model");
		assert.equal(read.config.roles["security-reviewer"]?.inheritModel, false);
		assert.equal(read.config.roles["security-reviewer"]?.model, "previous-frontier-model");

		const state = createDelegationState("review", read.config);
		const evalReviewer = evaluateSubagentCall(state, read.config, {
			role: "reviewer",
			task: "Review diff",
		});
		assert.equal(evalReviewer.allowed, true);
		assert.equal(evalReviewer.patches[0]?.provider, "example-anthropic");
		assert.equal(evalReviewer.patches[0]?.model, "previous-frontier-model");

		const evalSec = evaluateSubagentCall(state, read.config, {
			role: "security-reviewer",
			task: "Audit diff",
		});
		assert.equal(evalSec.allowed, true);
		assert.equal(evalSec.patches[0]?.model, "previous-frontier-model");

		// Explicit inheritModel: true still opts into parent model inheritance
		await writeFile(
			path.join(projectDir, ".pi", "orchestrator.json"),
			JSON.stringify({
				delegation: {
					roles: {
						reviewer: {
							model: "previous-frontier-model",
							inheritModel: true,
						},
					},
				},
			}),
		);
		const explicitInherit = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.equal(explicitInherit.config.roles.reviewer?.inheritModel, true);
	});
});

// --- PR17 Ticket 01: Harden self-review gate against pattern, extension, and turn-reset bypasses ---

test("PR17 T01: selfReviewBlockedPatterns matches mixed-case, non-reviewExtensions sensitive files, directory vs filename globs, and Windows backslash paths", () => {
	const cfg = DEFAULT_DELEGATION_CONFIG;
	const sensitivePaths = [
		// Mixed-case
		"src/Auth/login.ts",
		"src/Credentials.ts",
		// Non-reviewExtensions sensitive files
		"config/credentials.ini",
		"infra/policy.rego",
		"secrets/security/app.env",
		"certs/crypto/private.pem",
		"certs/crypto/signing.key",
		"public/auth/login.php",
		"credentials",
		// Directory vs filename globs
		"src/policy/enforce.ts",
		"src/auth.ts",
		"src/aws_credentials.ts",
		// Windows-style backslash paths
		"C:\\repo\\src\\Auth\\login.ts",
		"src\\auth.ts",
		"config\\credentials.ini",
		"src\\policy\\enforce.ts",
	];

	for (const sensitivePath of sensitivePaths) {
		const state = createDelegationState();
		recordFileMutation(state, cfg, sensitivePath, 4, 100);
		assert.equal(
			state.reviewRequired,
			true,
			`Expected ${sensitivePath} to arm reviewRequired even as single small file`,
		);
		assert.equal(
			state.dirtyReviewFiles.size,
			1,
			`Expected ${sensitivePath} to be tracked in dirtyReviewFiles`,
		);
		recordReviewInspection(state, 120);
		const res = recordMainModelReview(
			state,
			{ verdict: "pass", scope: sensitivePath, summary: "Clean" },
			125,
			cfg,
		);
		assert.equal(res.ok, false, `Expected ${sensitivePath} to be rejected for self-review`);
		assert.match(res.error ?? "", /security-reviewer/i);
		assert.equal(state.reviewVerified, false);
	}
});

test("PR17 T01: security turn dirty latch persists across resetTurnState and reclassifyTurn, cleared only by clearDirtyState or security-reviewer completion", () => {
	const cfg = DEFAULT_DELEGATION_CONFIG;
	const state = createDelegationState();
	assert.equal(state.securitySensitiveDirty, false);

	// 1. Mutate a benign file during a security turn -> latches securitySensitiveDirty
	resetTurnState(state, classifyTurn("Audit auth security vulnerabilities", cfg));
	assert.equal(state.turnMode, "security");
	recordFileMutation(state, cfg, "src/util.ts", 5, 100);
	assert.equal(state.securitySensitiveDirty, true);

	// 2. Subsequent turn reset to 'implement' must NOT clear securitySensitiveDirty
	resetTurnState(state, classifyTurn("Implement new feature across modules", cfg));
	assert.equal(state.turnMode, "implement");
	assert.equal(state.securitySensitiveDirty, true);

	// 3. Mid-turn reclassification to 'debug' must NOT clear securitySensitiveDirty
	const reclass = reclassifyTurn(state, cfg, classifyTurn("Debug failing test", cfg));
	assert.equal(reclass.changed, true);
	assert.equal(state.turnMode, "debug");
	assert.equal(state.securitySensitiveDirty, true);

	// 4. Self-review is still blocked after turn reset and reclassification
	recordReviewInspection(state, 120);
	const blockedRes = recordMainModelReview(
		state,
		{ verdict: "pass", scope: "src/util.ts", summary: "Clean" },
		125,
		cfg,
	);
	assert.equal(blockedRes.ok, false);
	assert.match(blockedRes.error ?? "", /security-reviewer/i);

	// 5. Regular 'reviewer' completion does NOT clear securitySensitiveDirty
	recordChildSettled(state, cfg, {
		runId: "r-rev-1",
		status: "completed",
		role: "reviewer",
		startedAt: 130,
		finishedAt: 140,
		report: { status: "ok", summary: "ok", unresolved: [] },
	});
	assert.equal(state.securitySensitiveDirty, true);

	// 6. 'security-reviewer' completion DOES clear securitySensitiveDirty
	recordChildSettled(state, cfg, {
		runId: "r-sec-1",
		status: "completed",
		role: "security-reviewer",
		startedAt: 150,
		finishedAt: 160,
		report: { status: "ok", summary: "ok", unresolved: [] },
	});
	assert.equal(state.securitySensitiveDirty, false);
	assert.equal(state.reviewVerified, true);

	// 7. clearDirtyState also clears securitySensitiveDirty
	resetTurnState(state, classifyTurn("Audit security issue", cfg));
	recordFileMutation(state, cfg, "src/other.ts", 2, 200);
	assert.equal(state.securitySensitiveDirty, true);
	clearDirtyState(state);
	assert.equal(state.securitySensitiveDirty, false);
});

test("PR17 review-fix T01: security turn mode arms reviewRequired even on 1-file 4-line edit and non-prose non-review files", () => {
	const cfg = enforceConfig();
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Audit security token handling", cfg));
	assert.equal(state.turnMode, "security");

	recordFileMutation(state, cfg, "src/util.ts", 4, 100);
	assert.equal(state.securitySensitiveDirty, true);
	assert.equal(state.reviewRequired, true);
	const gate = evaluateCompletionGate(state, cfg);
	assert.ok(gate.pending.includes("code-review"), `Expected code-review gate, got: ${gate.pending.join(",")}`);

	// Non-reviewExtensions non-prose file (e.g. config.json) in security mode also arms reviewRequired
	const jsonState = createDelegationState();
	resetTurnState(jsonState, classifyTurn("Audit security config", cfg));
	recordFileMutation(jsonState, cfg, "config.json", 3, 100);
	assert.equal(jsonState.securitySensitiveDirty, true);
	assert.equal(jsonState.reviewRequired, true);
});

test("PR17 review-fix T01: plain reviewer cannot satisfy reviewVerified on security-sensitive diffs or blocked paths", () => {
	const cfg = enforceConfig();

	// Case A: security turn dirty latch
	const secState = createDelegationState();
	resetTurnState(secState, classifyTurn("Audit security", cfg));
	recordFileMutation(secState, cfg, "src/util.ts", 4, 100);
	assert.equal(secState.reviewRequired, true);

	recordChildSettled(secState, cfg, {
		runId: "r-rev-sec",
		status: "completed",
		role: "reviewer",
		startedAt: 120,
		finishedAt: 130,
		report: { status: "ok", summary: "ok", unresolved: [] },
	});
	assert.equal(secState.reviewVerified, false, "plain reviewer must not verify security-turn diff");
	assert.ok(evaluateCompletionGate(secState, cfg).pending.includes("code-review"));

	recordChildSettled(secState, cfg, {
		runId: "r-sec-rev",
		status: "completed",
		role: "security-reviewer",
		startedAt: 140,
		finishedAt: 150,
		report: { status: "ok", summary: "ok", unresolved: [] },
	});
	assert.equal(secState.reviewVerified, true);
	assert.equal(secState.securitySensitiveDirty, false);
	assert.equal(evaluateCompletionGate(secState, cfg).pending.includes("code-review"), false);

	// Case B: implement turn editing blocked path (src/auth/login.ts)
	const blockedState = createDelegationState();
	recordFileMutation(blockedState, cfg, "src/auth/login.ts", 4, 100);
	assert.equal(blockedState.reviewRequired, true);

	recordChildSettled(blockedState, cfg, {
		runId: "r-rev-blocked",
		status: "completed",
		role: "reviewer",
		startedAt: 120,
		finishedAt: 130,
		report: { status: "ok", summary: "ok", unresolved: [] },
	});
	assert.equal(blockedState.reviewVerified, false, "plain reviewer must not verify blocked-path diff");
	assert.ok(evaluateCompletionGate(blockedState, cfg).pending.includes("code-review"));

	recordChildSettled(blockedState, cfg, {
		runId: "r-sec-blocked",
		status: "completed",
		role: "security-reviewer",
		startedAt: 140,
		finishedAt: 150,
		report: { status: "ok", summary: "ok", unresolved: [] },
	});
	assert.equal(blockedState.reviewVerified, true);
	assert.equal(evaluateCompletionGate(blockedState, cfg).pending.includes("code-review"), false);
});

test("PR17 review-fix T01: late-settling coder launched in security turn retains security taint after turnMode resets to implement", () => {
	const cfg = enforceConfig();
	const state = createDelegationState();

	// Turn 1: security turn spawns a coder
	resetTurnState(state, classifyTurn("Audit auth security", cfg));
	assert.equal(state.turnMode, "security");
	recordRunStarted(state, { runId: "r-late-sec-coder", role: "coder", at: 100 });

	// Turn 2: later user prompt resets turnMode to implement before coder settles
	resetTurnState(state, classifyTurn("Implement unrelated helper", cfg));
	assert.equal(state.turnMode, "implement");

	// Coder from Turn 1 settles with a 1-file, 4-line benign edit
	recordChildSettled(state, cfg, {
		runId: "r-late-sec-coder",
		status: "completed",
		role: "coder",
		startedAt: 105,
		finishedAt: 200,
		activitySummary: {
			editedFiles: [{ path: "src/util.ts", changedLines: 4, lastEditAt: 190 }],
			passedCommands: [{ command: "node --test", at: 195 }],
			lastEditAt: 190,
		},
	});

	assert.equal(state.securitySensitiveDirty, true);
	assert.equal(state.reviewRequired, true);
	assert.ok(evaluateCompletionGate(state, cfg).pending.includes("code-review"));
});

test("PR17 review-fix T01: selfReviewBlockedPatterns avoids author* false positives, catches oauth/user_auth/auth-service, handles repo-relative & symlink paths", async () => {
	const cfg = DEFAULT_DELEGATION_CONFIG;

	// Negative cases: author* files must NOT be blocked
	for (const benignPath of ["src/author.ts", "authors.json", "src/authors/list.ts", "src/coauthor.ts"]) {
		const state = createDelegationState();
		recordFileMutation(state, cfg, benignPath, 4, 100);
		assert.equal(state.reviewRequired, false, `Expected ${benignPath} NOT to arm reviewRequired`);
		recordReviewInspection(state, 120);
		const res = recordMainModelReview(
			state,
			{ verdict: "pass", scope: benignPath, summary: "Clean" },
			125,
			cfg,
		);
		assert.equal(res.ok, true, `Expected ${benignPath} to be allowed for self-review, got: ${res.error}`);
	}

	// Positive cases: auth/oauth/user_auth/auth-service MUST be blocked
	for (const sensitivePath of [
		"src/auth/login.ts",
		"src/oauth.ts",
		"src/user_auth.ts",
		"src/auth-service/token.ts",
	]) {
		const state = createDelegationState();
		recordFileMutation(state, cfg, sensitivePath, 4, 100);
		assert.equal(state.reviewRequired, true, `Expected ${sensitivePath} to arm reviewRequired`);
		recordReviewInspection(state, 120);
		const res = recordMainModelReview(
			state,
			{ verdict: "pass", scope: sensitivePath, summary: "Clean" },
			125,
			cfg,
		);
		assert.equal(res.ok, false, `Expected ${sensitivePath} to be rejected for self-review`);
	}

	// Checkout path containing /security/ must NOT false-match benign files
	const secCheckoutState = createDelegationState();
	recordFileMutation(secCheckoutState, cfg, "src/util.ts", 4, 100, "/tmp/security-checkout/repo");
	assert.equal(secCheckoutState.reviewRequired, false);
	recordReviewInspection(secCheckoutState, 120);
	const secCheckoutRes = recordMainModelReview(
		secCheckoutState,
		{ verdict: "pass", scope: "src/util.ts", summary: "Clean" },
		125,
		cfg,
	);
	assert.equal(secCheckoutRes.ok, true, `Checkout dir /security/ should not false-match: ${secCheckoutRes.error}`);

	// Repo-relative configured pattern without **/ (e.g. "src/auth/**") works with cwd
	const relCfg = { ...cfg, selfReviewBlockedPatterns: ["src/auth/**"] };
	const relState = createDelegationState();
	recordFileMutation(relState, relCfg, "src/auth/login.ts", 4, 100, "/tmp/my-repo");
	assert.equal(relState.reviewRequired, true);
	recordReviewInspection(relState, 120);
	const relRes = recordMainModelReview(
		relState,
		{ verdict: "pass", scope: "src/auth/login.ts", summary: "Clean" },
		125,
		relCfg,
	);
	assert.equal(relRes.ok, false);

	// Symlink to src/auth/login.ts MUST match
	await withTempDir(async (root) => {
		await mkdir(path.join(root, "src", "auth"), { recursive: true });
		await writeFile(path.join(root, "src", "auth", "login.ts"), "export const login = () => {};\n");
		await symlink(path.join(root, "src", "auth", "login.ts"), path.join(root, "src", "link.ts"));

		const symState = createDelegationState();
		recordFileMutation(symState, cfg, "src/link.ts", 4, 100, root);
		assert.equal(symState.reviewRequired, true, "Symlink to src/auth/login.ts must arm reviewRequired");
		recordReviewInspection(symState, 120);
		const symRes = recordMainModelReview(
			symState,
			{ verdict: "pass", scope: "src/link.ts", summary: "Clean" },
			125,
			cfg,
		);
		assert.equal(symRes.ok, false, "Symlink to src/auth/login.ts must reject self-review");
	});
});

test("PR17 review-fix T01: orchestrator.example.json, REVIEW_GUIDELINES.md, and docs/harness/reviews.md match DEFAULT_DELEGATION_CONFIG.selfReviewBlockedPatterns", () => {
	const repoRoot = path.resolve(import.meta.dirname, "../../../..");
	const exampleJson = JSON.parse(
		readFileSync(path.join(repoRoot, ".pi/extensions/orchestrator/orchestrator.example.json"), "utf8"),
	) as { delegation?: { selfReviewBlockedPatterns?: string[] } };
	assert.deepEqual(
		exampleJson.delegation?.selfReviewBlockedPatterns,
		DEFAULT_DELEGATION_CONFIG.selfReviewBlockedPatterns,
	);

	const reviewGuidelines = readFileSync(path.join(repoRoot, "REVIEW_GUIDELINES.md"), "utf8").replace(/\s+/g, " ");
	const reviewsDoc = readFileSync(path.join(repoRoot, "docs/harness/reviews.md"), "utf8").replace(/\s+/g, " ");
	const expectedInline = DEFAULT_DELEGATION_CONFIG.selfReviewBlockedPatterns.map((p) => `\`${p}\``).join(", ");
	assert.ok(
		reviewGuidelines.includes(expectedInline),
		`REVIEW_GUIDELINES.md must list canonical selfReviewBlockedPatterns: ${expectedInline}`,
	);
	assert.ok(
		reviewsDoc.includes(expectedInline),
		`docs/harness/reviews.md must list canonical selfReviewBlockedPatterns: ${expectedInline}`,
	);
});

test("PR18 fix-03: passing tests in worktree B do not clear testsVerified for untested edits in worktree A", () => {
	const cfg = DEFAULT_DELEGATION_CONFIG;
	const state = createDelegationState();

	// Candidate 1 edits a code file in worktree A
	recordChildSettled(
		state,
		cfg,
		{
			runId: "cand-1",
			status: "completed",
			role: "coder",
			cwd: "/repo/.worktrees/arena-1",
			startedAt: 50,
			finishedAt: 100,
			activitySummary: {
				editedFiles: [{ path: "src/a.ts", changedLines: 12, lastEditAt: 90 }],
				passedCommands: [],
				lastEditAt: 90,
			},
		},
		null,
		"/repo",
	);
	assert.equal(state.testsRequired, true);
	assert.equal(state.testsVerified, false);

	// Candidate 2 edits and passes tests in a DIFFERENT worktree B
	recordChildSettled(
		state,
		cfg,
		{
			runId: "cand-2",
			status: "completed",
			role: "coder",
			cwd: "/repo/.worktrees/arena-2",
			startedAt: 110,
			finishedAt: 200,
			activitySummary: {
				editedFiles: [{ path: "src/b.ts", changedLines: 8, lastEditAt: 150 }],
				passedCommands: [{ command: "node --test", at: 180 }],
				lastEditAt: 150,
			},
		},
		null,
		"/repo",
	);
	assert.equal(state.testsVerified, false, "Candidate 2 passing tests in arena-2 must NOT verify edits in arena-1");
	assert.deepEqual(evaluateCompletionGate(state, cfg).pending.includes("tests"), true);

	// Candidate 1 now passes tests in worktree A -> testsVerified becomes true
	recordChildSettled(
		state,
		cfg,
		{
			runId: "cand-1-test",
			status: "completed",
			role: "coder",
			cwd: "/repo/.worktrees/arena-1",
			startedAt: 210,
			finishedAt: 260,
			activitySummary: {
				editedFiles: [],
				passedCommands: [{ command: "node --test", at: 250 }],
				lastEditAt: 0,
			},
		},
		null,
		"/repo",
	);
	assert.equal(state.testsVerified, true, "passing tests in arena-1 after arena-2 clears testsVerified");
});

test("PR18-19 T02a: cancelled runs and deleted worktrees do not wedge evaluateCompletionGate", async () => {
	await withTempDir(async (dir) => {
		const cfg = DEFAULT_DELEGATION_CONFIG;
		const mainRepo = path.join(dir, "main-repo");
		const arenaCancelled = path.join(dir, "arena-cancelled");
		const arenaDeleted = path.join(dir, "arena-deleted");
		await mkdir(path.join(mainRepo, ".git"), { recursive: true });
		await mkdir(path.join(arenaCancelled, ".git"), { recursive: true });
		await mkdir(path.join(arenaDeleted, ".git"), { recursive: true });

		const state = createDelegationState();

		// 1. Cancelled run in a deleted arenaCancelled worktree must not poison dirtyTestCwds or dirtyReviewFiles
		recordChildSettled(
			state,
			cfg,
			{
				runId: "cand-cancelled",
				status: "cancelled",
				role: "coder",
				cwd: arenaCancelled,
				startedAt: 10,
				finishedAt: 50,
				activitySummary: {
					editedFiles: [{ path: "src/lost.ts", changedLines: 100, lastEditAt: 40 }],
					passedCommands: [],
					lastEditAt: 40,
				},
			},
			null,
			mainRepo,
		);
		await rm(arenaCancelled, { recursive: true, force: true });
		assert.deepEqual(evaluateCompletionGate(state, cfg).pending, []);
		assert.equal(state.dirtyTestCwds.size, 0);
		assert.equal(state.dirtyReviewFiles.size, 0);

		// 2. Failed run in arenaDeleted records dirtyTestCwds, and mainRepo also has an edit
		recordChildSettled(
			state,
			cfg,
			{
				runId: "cand-failed",
				status: "failed",
				role: "coder",
				cwd: arenaDeleted,
				startedAt: 60,
				finishedAt: 100,
				activitySummary: {
					editedFiles: [{ path: "src/fail.ts", changedLines: 10, lastEditAt: 90 }],
					passedCommands: [],
					lastEditAt: 90,
				},
			},
			null,
			mainRepo,
		);
		recordFileMutation(state, cfg, path.join(mainRepo, "src/app.ts"), 5, 110, mainRepo);
		assert.equal(state.dirtyTestCwds.size, 2);

		// Delete arenaDeleted worktree from disk
		await rm(arenaDeleted, { recursive: true, force: true });

		// Passing tests in mainRepo prunes deleted arenaDeleted and satisfies the tests gate
		const verified = recordPassedCommand(state, cfg, "node --test", 120, null, mainRepo);
		assert.equal(verified, true);
		assert.equal(state.dirtyTestCwds.size, 0);
		assert.equal(evaluateCompletionGate(state, cfg).pending.includes("tests"), false);
	});
});

test("PR18-19 T02b: recordPassedCommand isolates named worktrees, avoids wildcard clear on undefined cwd, and never flips testsVerified true->false", () => {
	const cfg = DEFAULT_DELEGATION_CONFIG;
	const state = createDelegationState();

	recordFileMutation(state, cfg, "/repo/.worktrees/arena-1/src/a.ts", 5, 100, "/repo/.worktrees/arena-1");
	recordFileMutation(state, cfg, "/repo/src/b.ts", 5, 110, "/repo");

	// Parent-side pass in /repo clears /repo only, not /repo/.worktrees/arena-1
	assert.equal(recordPassedCommand(state, cfg, "node --test", 200, null, "/repo"), false);
	assert.equal(state.dirtyTestCwds.has("/repo"), false);
	assert.equal(state.dirtyTestCwds.has("/repo/.worktrees/arena-1"), true);
	assert.equal(state.testsVerified, false);

	// Omitting cwd does NOT wildcard-clear named worktree entries
	assert.equal(recordPassedCommand(state, cfg, "node --test", 210, null, undefined), false);
	assert.equal(state.dirtyTestCwds.has("/repo/.worktrees/arena-1"), true);
	assert.equal(state.testsVerified, false);

	// Unknown "" fallback key IS cleared by undefined cwd, and also by named cwd
	recordFileMutation(state, cfg, "src/unknown.ts", 5, 220, undefined);
	assert.equal(state.dirtyTestCwds.has(""), true);
	assert.equal(recordPassedCommand(state, cfg, "node --test", 230, null, undefined), false);
	assert.equal(state.dirtyTestCwds.has(""), false);
	assert.equal(state.dirtyTestCwds.has("/repo/.worktrees/arena-1"), true);

	recordFileMutation(state, cfg, "src/unknown2.ts", 5, 240, undefined);
	assert.equal(state.dirtyTestCwds.has(""), true);
	assert.equal(recordPassedCommand(state, cfg, "node --test", 250, null, "/repo/.worktrees/arena-1"), true);
	assert.equal(state.dirtyTestCwds.size, 0);
	assert.equal(state.testsVerified, true);

	// Once testsVerified is true, an unrelated cwd call (even with a leftover entry) must not flip it back to false
	state.dirtyTestCwds.set("/repo/.worktrees/unrelated", 10);
	recordPassedCommand(state, cfg, "node --test", 260, null, "/repo");
	assert.equal(state.testsVerified, true);
});

test("PR18-19 T02c: gateDecided with passed verification clears dirtyTestCwds so subsequent bash runs keep testsVerified true", async () => {
	await withTempDir(async (cwd) => {
		const host = await startOrchestrator(cwd);
		await runPrompt(host, "Implement feature");

		// Child coder edits in a separate worktree without running tests there
		host.pi.events.emit(ORCHESTRATION_EVENTS.runSettled, {
			runId: "cand-1",
			status: "completed",
			role: "coder",
			cwd: "/repo/.worktrees/arena-1",
			startedAt: 10,
			finishedAt: 50,
			activitySummary: {
				editedFiles: [{ path: "src/a.ts", changedLines: 5, lastEditAt: 40 }],
				passedCommands: [],
				lastEditAt: 40,
			},
		});

		// Gate decides settle with verification passed -> must clear dirtyTestCwds
		host.pi.events.emit(ORCHESTRATION_EVENTS.gateDecided, {
			action: "settle",
			verdict: {
				verification: { status: "passed" },
			},
		});

		// Subsequent bash tool_result in parent cwd must not flip testsVerified back to false
		await host.fire("tool_result", {
			toolName: "bash",
			input: { command: "node --test" },
			isError: false,
			content: [],
		});

		await host.runCommand("delegation", "--json");
		const statusMsg = String(host.messages.at(-1)?.message.content ?? "");
		const parsed = JSON.parse(statusMsg) as { state: { testsVerified: boolean; pendingGates: string[] } };
		assert.equal(parsed.state.testsVerified, true);
		assert.equal(parsed.state.pendingGates.includes("tests"), false);
	});
});

test("PR18-19 T02d: subdirectory and symlink cwds normalize to the canonical git worktree root", async () => {
	await withTempDir(async (dir) => {
		const cfg = DEFAULT_DELEGATION_CONFIG;
		const repoRoot = path.join(dir, "repo");
		const subDir = path.join(repoRoot, "packages", "foo");
		const repoLink = path.join(dir, "repo-link");
		await mkdir(path.join(repoRoot, ".git"), { recursive: true });
		await mkdir(subDir, { recursive: true });
		await symlink(repoRoot, repoLink, "dir");

		// Edit recorded at repoRoot, tests run in packages/foo subdirectory
		const state1 = createDelegationState();
		recordFileMutation(state1, cfg, path.join(repoRoot, "src/index.ts"), 8, 100, repoRoot);
		assert.equal(recordPassedCommand(state1, cfg, "node --test", 150, null, subDir), true);
		assert.equal(state1.dirtyTestCwds.size, 0);
		assert.deepEqual(evaluateCompletionGate(state1, cfg).pending, []);

		// Edit recorded via symlinked repo root, tests run in real packages/foo subdirectory
		const state2 = createDelegationState();
		recordFileMutation(state2, cfg, path.join(repoLink, "src/index.ts"), 8, 100, repoLink);
		assert.equal(recordPassedCommand(state2, cfg, "node --test", 150, null, subDir), true);
		assert.equal(state2.dirtyTestCwds.size, 0);
		assert.deepEqual(evaluateCompletionGate(state2, cfg).pending, []);
	});
});

test("Ticket 03 (bug 1): passing command in deleted nested worktree does not walk up to parent repo .git and clear mainRepo dirtyTestCwds", async () => {
	await withTempDir(async (dir) => {
		const cfg = DEFAULT_DELEGATION_CONFIG;
		const mainRepo = path.join(dir, "main-repo");
		const nestedDeletedWorktree = path.join(mainRepo, ".worktrees", "arena-deleted");
		await mkdir(path.join(mainRepo, ".git"), { recursive: true });
		// nestedDeletedWorktree does NOT exist on disk (deleted)

		const state = createDelegationState();
		recordFileMutation(state, cfg, path.join(mainRepo, "src/app.ts"), 5, 100, mainRepo);
		assert.equal(state.dirtyTestCwds.size, 1);

		// A passing test command attributed to the removed nested worktree must NOT clear mainRepo
		const verified = recordPassedCommand(state, cfg, "node --test", 150, null, nestedDeletedWorktree);
		assert.equal(verified, false);
		assert.equal(state.testsVerified, false);
		assert.equal(state.dirtyTestCwds.size, 1);
		assert.deepEqual(evaluateCompletionGate(state, cfg).pending, ["tests"]);
	});
});

test("Ticket 03 (bug 2): cancelled coder in a surviving live repo still arms testsRequired, reviewRequired, and securitySensitiveDirty", async () => {
	await withTempDir(async (dir) => {
		const cfg = enforceConfig();
		const mainRepo = path.join(dir, "main-repo");
		await mkdir(path.join(mainRepo, ".git"), { recursive: true });

		const state = createDelegationState();
		resetTurnState(state, classifyTurn("Audit security auth flow", cfg));
		assert.equal(state.turnMode, "security");

		recordChildSettled(
			state,
			cfg,
			{
				runId: "coder-cancelled-live",
				status: "cancelled",
				role: "coder",
				cwd: mainRepo,
				startedAt: 10,
				finishedAt: 50,
				activitySummary: {
					editedFiles: [{ path: "src/auth.ts", changedLines: 60, lastEditAt: 40 }],
					passedCommands: [],
					lastEditAt: 40,
				},
			},
			null,
			mainRepo,
		);

		assert.equal(state.testsRequired, true);
		assert.equal(state.testsVerified, false);
		assert.equal(state.reviewRequired, true);
		assert.equal(state.reviewVerified, false);
		assert.equal(state.securitySensitiveDirty, true);
		assert.equal(state.dirtyTestCwds.size, 1);
		assert.equal(state.dirtyReviewFiles.size, 1);
		assert.deepEqual(evaluateCompletionGate(state, cfg).pending, ["tests", "code-review"]);
	});
});

test("Ticket 03 (bug 3): deleted worktree paths are pruned from dirtyReviewFiles and recompute reviewRequired/securitySensitiveDirty, while deleted files in surviving repo stay tracked", async () => {
	await withTempDir(async (dir) => {
		const cfg = enforceConfig();
		const mainRepo = path.join(dir, "main-repo");
		const arenaDeleted = path.join(mainRepo, ".worktrees", "arena-deleted");
		await mkdir(path.join(mainRepo, ".git"), { recursive: true });
		await mkdir(path.join(arenaDeleted, ".git"), { recursive: true });

		// Part A: deleted worktree's review/security edits are pruned, leaving surviving small edit below threshold
		const state = createDelegationState();
		resetTurnState(state, classifyTurn("Audit security auth", cfg));
		recordChildSettled(
			state,
			cfg,
			{
				runId: "cand-deleted-sec",
				status: "failed",
				role: "coder",
				cwd: arenaDeleted,
				startedAt: 10,
				finishedAt: 50,
				activitySummary: {
					editedFiles: [{ path: "src/auth.ts", changedLines: 60, lastEditAt: 40 }],
					passedCommands: [],
					lastEditAt: 40,
				},
			},
			null,
			mainRepo,
		);
		resetTurnState(state, classifyTurn("Implement small helper", cfg));
		recordFileMutation(state, cfg, path.join(mainRepo, "src/helper.ts"), 5, 100, mainRepo);
		assert.equal(state.dirtyReviewFiles.size, 2);
		assert.equal(state.reviewRequired, true);
		assert.equal(state.securitySensitiveDirty, true);

		// Remove arenaDeleted from disk
		await rm(arenaDeleted, { recursive: true, force: true });

		const gate = evaluateCompletionGate(state, cfg);
		assert.equal(state.dirtyReviewFiles.size, 1);
		assert.equal(state.dirtyReviewLines, 5);
		assert.equal(state.reviewRequired, false);
		assert.equal(state.securitySensitiveDirty, false);
		assert.deepEqual(gate.pending, ["tests"]);

		// Part B: legitimately deleted file inside a surviving repo must NOT be pruned
		const stateB = createDelegationState();
		const doomedFile = path.join(mainRepo, "src", "removed-file.ts");
		await mkdir(path.dirname(doomedFile), { recursive: true });
		await writeFile(doomedFile, "export const x = 1;\n", "utf8");
		recordFileMutation(stateB, cfg, doomedFile, 80, 100, mainRepo);
		await rm(doomedFile, { force: true });

		const gateB = evaluateCompletionGate(stateB, cfg);
		assert.equal(stateB.dirtyReviewFiles.size, 1);
		assert.equal(stateB.reviewRequired, true);
		assert.deepEqual(gateB.pending, ["tests", "code-review"]);
	});
});

test("isVerifyCommand rejects shell comments and output redirections while allowing 2>&1 and pipes", () => {
	const cfg = DEFAULT_DELEGATION_CONFIG;
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement", cfg));

	assert.equal(isVerifyCommand("echo hack >> src/app.ts # pytest", cfg), false);
	assert.equal(isVerifyCommand("echo hack >> src/app.ts && echo hack > src/new.ts # pytest", cfg), false);
	assert.equal(isVerifyCommand("echo hack # pytest", cfg), false);
	assert.equal(isVerifyCommand("pytest > out.txt", cfg), false);
	assert.equal(isVerifyCommand("pytest >> out.txt", cfg), false);
	assert.equal(isVerifyCommand("pytest 2>&1", cfg), true);
	assert.equal(isVerifyCommand("pytest 2>&1 | tail -n 20", cfg), true);
	assert.equal(isVerifyCommand("node --test -t 'a > b' foo.test.ts", cfg), true);

	recordFileMutation(state, cfg, "src/app.ts", 5, 100);
	assert.equal(state.testsRequired, true);
	assert.equal(state.testsVerified, false);

	assert.equal(recordPassedCommand(state, cfg, "echo hack >> src/app.ts # pytest", 110), false);
	assert.equal(state.testsVerified, false);

	assert.equal(recordPassedCommand(state, cfg, "pytest 2>&1 | tail -n 20", 120), true);
	assert.equal(state.testsVerified, true);
});

test("deleted failed arena worktree with src/auth.ts does not wedge plain reviewer settling on main-repo non-security edits", async () => {
	await withTempDir(async (dir) => {
		const cfg = DEFAULT_DELEGATION_CONFIG;
		const mainRepo = path.join(dir, "main-repo");
		const arenaDeleted = path.join(mainRepo, ".worktrees", "arena-failed");
		await mkdir(path.join(mainRepo, ".git"), { recursive: true });
		await mkdir(path.join(arenaDeleted, ".git"), { recursive: true });

		const state = createDelegationState();
		resetTurnState(state, classifyTurn("Audit security auth", cfg));
		recordChildSettled(
			state,
			cfg,
			{
				runId: "arena-failed-sec",
				status: "failed",
				role: "coder",
				cwd: arenaDeleted,
				startedAt: 10,
				finishedAt: 50,
				activitySummary: {
					editedFiles: [{ path: "src/auth.ts", changedLines: 60, lastEditAt: 40 }],
					passedCommands: [],
					lastEditAt: 40,
				},
			},
			null,
			mainRepo,
		);

		resetTurnState(state, classifyTurn("Implement feature", cfg));
		recordFileMutation(state, cfg, path.join(mainRepo, "src/feature.ts"), 60, 100, mainRepo);
		assert.equal(state.reviewRequired, true);
		assert.equal(state.securitySensitiveDirty, true);

		// Delete the failed arena worktree on disk before plain reviewer settles
		await rm(arenaDeleted, { recursive: true, force: true });

		recordChildSettled(
			state,
			cfg,
			{
				runId: "plain-reviewer-main",
				status: "completed",
				role: "reviewer",
				cwd: mainRepo,
				startedAt: 110,
				finishedAt: 150,
				report: { status: "ok", summary: "ok", unresolved: [] },
			},
			null,
			mainRepo,
		);

		assert.equal(state.securitySensitiveDirty, false);
		assert.equal(state.reviewVerified, true);
	});
});

test("R2-01: cross-worktree absolute-path edit in mainRepo from arenaWt keeps mainRepo tests and security-reviewer gates armed after arenaWt deletion", async () => {
	await withTempDir(async (dir) => {
		const cfg = enforceConfig();
		const mainRepo = path.join(dir, "main-repo");
		const arenaWt = path.join(mainRepo, ".worktrees", "arena-1");
		await mkdir(path.join(mainRepo, ".git"), { recursive: true });
		await mkdir(path.join(mainRepo, "src"), { recursive: true });
		await mkdir(path.join(arenaWt, ".git"), { recursive: true });
		const mainAuth = path.join(mainRepo, "src", "auth.ts");
		await writeFile(mainAuth, "export const auth = true;\n", "utf8");

		// Part A: fresh edit of mainRepo/src/auth.ts from arenaWt (security turn)
		const stateA = createDelegationState();
		resetTurnState(stateA, classifyTurn("Audit security auth", cfg));
		recordFileMutation(stateA, cfg, mainAuth, 10, 100, arenaWt);
		assert.equal(stateA.testsRequired, true);
		assert.equal(stateA.testsVerified, false);
		assert.equal(stateA.reviewRequired, true);
		assert.equal(stateA.securitySensitiveDirty, true);

		// Part B: mainRepo edits mainAuth first, then arenaWt also edits mainAuth (overwrite attempt, implement turn)
		const stateB = createDelegationState();
		resetTurnState(stateB, classifyTurn("Implement auth", cfg));
		recordFileMutation(stateB, cfg, mainAuth, 5, 100, mainRepo);
		recordFileMutation(stateB, cfg, mainAuth, 5, 150, arenaWt);

		// Delete arenaWt
		await rm(arenaWt, { recursive: true, force: true });

		const gateA = evaluateCompletionGate(stateA, cfg);
		assert.equal(stateA.testsVerified, false);
		assert.equal(stateA.dirtyReviewFiles.has(mainAuth), true);
		assert.equal(stateA.reviewRequired, true);
		assert.equal(stateA.securitySensitiveDirty, true);
		assert.deepEqual(gateA.pending, ["tests", "code-review"]);

		const gateB = evaluateCompletionGate(stateB, cfg);
		assert.equal(stateB.testsVerified, false);
		assert.equal(stateB.dirtyReviewFiles.has(mainAuth), true);
		assert.equal(stateB.reviewRequired, true);
		assert.deepEqual(gateB.pending, ["tests", "code-review"]);
		// Plain reviewer must not satisfy security-sensitive file mainRepo/src/auth.ts
		recordChildSettled(
			stateB,
			cfg,
			{
				runId: "plain-rev-b",
				status: "completed",
				role: "reviewer",
				cwd: mainRepo,
				startedAt: 160,
				finishedAt: 170,
				report: { status: "ok", summary: "ok", unresolved: [] },
			},
			null,
			mainRepo,
		);
		assert.equal(stateB.reviewVerified, false);
	});
});

test("R2-01: pruning a deleted worktree recomputes lastReviewEditAt to the surviving mainRepo edit timestamp (or 0 when empty)", async () => {
	await withTempDir(async (dir) => {
		const cfg = DEFAULT_DELEGATION_CONFIG;
		const mainRepo = path.join(dir, "main-repo");
		const arenaWt = path.join(mainRepo, ".worktrees", "arena-later");
		await mkdir(path.join(mainRepo, ".git"), { recursive: true });
		await mkdir(path.join(mainRepo, "src"), { recursive: true });
		await mkdir(path.join(arenaWt, ".git"), { recursive: true });

		const state = createDelegationState();
		resetTurnState(state, classifyTurn("Implement feature", cfg));
		// mainRepo edited at t=100
		recordFileMutation(state, cfg, path.join(mainRepo, "src", "feature.ts"), 60, 100, mainRepo);
		// arenaWt edited later at t=200
		recordFileMutation(state, cfg, path.join(arenaWt, "src", "scratch.ts"), 60, 200, arenaWt);
		assert.equal(state.lastReviewEditAt, 200);

		// Delete arenaWt before a concurrent mainRepo reviewer (started at t=150) settles
		await rm(arenaWt, { recursive: true, force: true });

		recordChildSettled(
			state,
			cfg,
			{
				runId: "reviewer-main",
				status: "completed",
				role: "reviewer",
				cwd: mainRepo,
				startedAt: 150,
				finishedAt: 250,
				report: { status: "ok", summary: "ok", unresolved: [] },
			},
			null,
			mainRepo,
		);

		assert.equal(state.lastReviewEditAt, 100);
		assert.equal(state.reviewVerified, true);

		// Also verify lastReviewEditAt resets to 0 if all dirty review files belonged to a deleted worktree
		const arenaOnly = path.join(mainRepo, ".worktrees", "arena-only");
		await mkdir(path.join(arenaOnly, ".git"), { recursive: true });
		const state2 = createDelegationState();
		resetTurnState(state2, classifyTurn("Implement feature", cfg));
		recordFileMutation(state2, cfg, path.join(arenaOnly, "src", "only.ts"), 60, 300, arenaOnly);
		assert.equal(state2.lastReviewEditAt, 300);

		await rm(arenaOnly, { recursive: true, force: true });
		evaluateCompletionGate(state2, cfg);
		assert.equal(state2.lastReviewEditAt, 0);
	});
});

test("R2-01: isVerifyCommand rejects chained/failure-swallowing/mutating/unanchored commands while allowing legitimate verify commands and custom patterns", () => {
	const cfg = DEFAULT_DELEGATION_CONFIG;

	// Must reject:
	assert.equal(isVerifyCommand('git commit -m "fix pytest"', cfg), false);
	assert.equal(isVerifyCommand("echo pytest", cfg), false);
	assert.equal(isVerifyCommand("echo hack | tee -a src/app.ts && echo pytest", cfg), false);
	assert.equal(isVerifyCommand("bash -c 'echo hack >> src/app.ts # pytest'", cfg), false);
	assert.equal(isVerifyCommand("sh -c 'pytest'", cfg), false);
	assert.equal(isVerifyCommand("pytest || echo ignored", cfg), false);
	assert.equal(isVerifyCommand("node --test; echo ignored", cfg), false);
	assert.equal(isVerifyCommand("pytest &", cfg), false);
	assert.equal(isVerifyCommand("pytest | tee out.txt", cfg), false);
	assert.equal(isVerifyCommand("cd sub && echo pytest", cfg), false);
	assert.equal(isVerifyCommand("cd sub", cfg), false);

	// Legitimate commands must still pass:
	assert.equal(isVerifyCommand("node --test", cfg), true);
	assert.equal(isVerifyCommand("pytest", cfg), true);
	assert.equal(isVerifyCommand("npm test", cfg), true);
	assert.equal(isVerifyCommand("cd sub && npm test", cfg), true);
	assert.equal(isVerifyCommand("node --test 2>&1 | tail -n 20", cfg), true);

	// Custom verifyCommandPatterns must still work cleanly:
	const customCfg: DelegationConfig = {
		...cfg,
		verifyCommandPatterns: [String.raw`\bmy-custom-runner\b`],
	};
	assert.equal(isVerifyCommand("my-custom-runner --all", customCfg), true);
	assert.equal(isVerifyCommand("cd pkg && my-custom-runner --all", customCfg), true);
	assert.equal(isVerifyCommand("my-custom-runner || true", customCfg), false);
	assert.equal(isVerifyCommand("my-custom-runner | tee log.txt", customCfg), false);
});

test("edge case #1: isVerifyCommand restricts pipe sinks to read-only filters and rejects mutating stage-0 flags", () => {
	const cfg = DEFAULT_DELEGATION_CONFIG;

	// Disallowed pipe sinks
	assert.equal(isVerifyCommand("pytest | echo ok", cfg), false);
	assert.equal(isVerifyCommand("pytest | env tee src/app.ts", cfg), false);
	assert.equal(isVerifyCommand('pytest | python3 -c "print(1)"', cfg), false);
	assert.equal(isVerifyCommand("pytest | bash", cfg), false);
	assert.equal(isVerifyCommand("pytest | sed -i 's/a/b/' src/app.ts", cfg), false);

	// Disallowed mutating stage-0 flags (including quoted flags)
	assert.equal(isVerifyCommand('node --test -e "1"', cfg), false);
	assert.equal(isVerifyCommand("ruff format src/", cfg), false);
	assert.equal(isVerifyCommand("ruff check --fix src/", cfg), false);
	assert.equal(isVerifyCommand(`ruff check '"--fix"' src/`, cfg), false);
	assert.equal(isVerifyCommand("cargo clippy --fix", cfg), false);

	// Allowed read-only pipe sinks
	assert.equal(isVerifyCommand("node --test | tail -n 50", cfg), true);
	assert.equal(isVerifyCommand("pytest | head -n 20", cfg), true);
	assert.equal(isVerifyCommand("npm test 2>&1 | tail -n 30", cfg), true);
	assert.equal(isVerifyCommand("pytest | grep FAILED", cfg), true);
	assert.equal(isVerifyCommand("pytest | sed -n '1,20p'", cfg), true);
});

test("edge case #4: cancelled/failed worker whose arena cwd was deleted before settlement still records edits to surviving mainRepo/src/auth.ts", async () => {
	await withTempDir(async (dir) => {
		const cfg = enforceConfig();
		const mainRepo = path.join(dir, "main-repo");
		const arenaDeleted = path.join(mainRepo, ".worktrees", "arena-deleted");
		await mkdir(path.join(mainRepo, ".git"), { recursive: true });
		await mkdir(path.join(mainRepo, "src"), { recursive: true });
		await mkdir(path.join(arenaDeleted, ".git"), { recursive: true });
		const mainAuth = path.join(mainRepo, "src", "auth.ts");
		await writeFile(mainAuth, "export const auth = true;\n", "utf8");

		// Delete the arena worktree before settlement
		await rm(arenaDeleted, { recursive: true, force: true });

		for (const status of ["cancelled", "failed"] as const) {
			const state = createDelegationState();
			resetTurnState(state, classifyTurn("Implement auth", cfg));

			recordChildSettled(
				state,
				cfg,
				{
					runId: `worker-${status}`,
					status,
					role: "coder",
					cwd: arenaDeleted,
					startedAt: 10,
					finishedAt: 50,
					activitySummary: {
						editedFiles: [
							{ path: mainAuth, changedLines: 12, lastEditAt: 40 },
							{ path: "src/scratch.ts", changedLines: 8, lastEditAt: 35 },
						],
						passedCommands: [],
						lastEditAt: 40,
					},
				},
				null,
				mainRepo,
			);

			assert.equal(state.testsRequired, true);
			assert.equal(state.testsVerified, false);
			assert.equal(state.reviewRequired, true);
			assert.equal(state.dirtyReviewFiles.has(mainAuth), true);
			assert.equal(state.dirtyReviewFiles.has(path.join(arenaDeleted, "src", "scratch.ts")), false);

			const gate = evaluateCompletionGate(state, cfg);
			assert.deepEqual(gate.pending, ["tests", "code-review"]);

			// Plain reviewer must not satisfy security-sensitive mainRepo/src/auth.ts
			recordChildSettled(
				state,
				cfg,
				{
					runId: `plain-rev-${status}`,
					status: "completed",
					role: "reviewer",
					cwd: mainRepo,
					startedAt: 60,
					finishedAt: 80,
					report: { status: "ok", summary: "ok", unresolved: [] },
				},
				null,
				mainRepo,
			);
			assert.equal(state.reviewVerified, false);
		}
	});
});

// --- Ticket 01: Built-in oracle role with strict read-only guardrails ---

test("Ticket 01: DEFAULT_ROLES.oracle inherits the parent model and has read-only tools", () => {
	const oracle = DEFAULT_ROLES.oracle;
	assert.ok(oracle, "DEFAULT_ROLES.oracle must exist");
	assert.equal(oracle.provider, undefined);
	assert.equal(oracle.model, undefined);
	assert.equal(oracle.inheritModel, true);
	assert.equal(oracle.thinking, "high");
	assert.deepEqual(oracle.tools, ["read", "grep", "find", "ls", "bash"]);
	assert.equal(oracle.configuredByUser, false);
	assert.match(oracle.description, /high-risk|complex|tradeoff|spec|stall/i);
});

test("built-in oracle inherits the parent model without a fallback warning", async () => {
	await withTempDir(async (cwd) => {
		const host = await startOrchestrator(cwd, {
			modelRegistry: {
				getProviderAuthStatus: () => ({ configured: false }),
			},
		});
		await runPrompt(host, "Design a high-risk migration");

		const oracleInput: Record<string, unknown> = {
			role: "oracle",
			task: "Stress-test the migration plan",
		};
		assert.equal(await host.fire("tool_call", { toolName: "subagent", input: oracleInput }), undefined);
		assert.equal("provider" in oracleInput, false);
		assert.equal("model" in oracleInput, false);
		assert.equal(oracleInput.thinking, "high");
		assert.deepEqual(oracleInput.tools, ["read", "grep", "find", "ls", "bash"]);
		assert.equal(host.notifications.some((n) => /falling back/i.test(n.message)), false);
	});
});

test("Ticket 01: formatDelegationSection and subagent tool description include oracle with post-stall guidance", () => {
	const section = formatDelegationSection(enforceConfig());
	assert.match(section, /- oracle \(inherit parent model, thinking=high, tools=\[read,grep,find,ls,bash\]\):/);
	assert.match(section, /\*\*Delegate by default \(`subagent`\):\*\*.*`oracle`/);
	assert.match(section, /Steer at most 2 times.*`oracle`.*direct parent editing unlocks/s);

	const subagentSource = readFileSync(new URL("../../subagent/bootstrap/parent.ts", import.meta.url), "utf8");
	const descMatch = subagentSource.match(/const SUBAGENT_DESCRIPTION =\s*"([^"]+)";/);
	assert.ok(descMatch, "SUBAGENT_DESCRIPTION must exist in .pi/extensions/subagent/bootstrap/parent.ts");
	assert.match(descMatch[1]!, /role \(explore\|research\|oracle\|coder\|reviewer\|security-reviewer\)/);
});

test("PR #22 Ticket 02: oracle spawns with zero baseline --skill flags, honors explicit skills, and uses read-only default maxTurns", async () => {
	await withTempAgentDir(async (dir) => {
		const spawner = createFakeRpcSpawner();
		const tools = new Map<string, Record<string, unknown>>();
		const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>();
		const pi = {
			registerFlag: () => undefined,
			registerCommand: () => undefined,
			getFlag: () => undefined,
			registerTool: (tool: Record<string, unknown>) => {
				tools.set(tool.name as string, tool);
			},
			registerMessageRenderer: () => undefined,
			registerEntryRenderer: () => undefined,
			on: (event: string, handler: (...args: unknown[]) => unknown) => {
				const list = handlers.get(event) ?? [];
				list.push(handler);
				handlers.set(event, list);
				return () => undefined;
			},
			getThinkingLevel: () => "medium",
			getActiveTools: () => ["read", "bash", "edit", "write"],
			sendMessage: () => undefined,
			appendEntry: () => undefined,
			events: { emit: () => undefined, on: () => () => undefined },
			exec: async () => ({ code: 0, stdout: "", stderr: "" }),
		};
		const ctx = {
			cwd: process.cwd(),
			mode: "tui",
			hasUI: true,
			isProjectTrusted: () => true,
			sessionManager: {
				getSessionId: () => "11111111-2222-4333-8444-555555555555",
				getSessionFile: () => undefined,
				getEntries: () => [],
				getBranch: () => [],
				getLeafId: () => null,
			},
			model: { provider: "example", id: "parent/model" },
			ui: {
				notify: () => undefined,
				confirm: async () => true,
				select: async (_t: string, opts: string[]) => opts[0],
				input: async () => undefined,
				editor: async () => undefined,
				setWidget: () => undefined,
				setStatus: () => undefined,
				setFooter: () => undefined,
			},
		};
		const ext = createSubagentExtension({ spawnRpc: spawner.spawnRpc });
		ext(pi as never);
		for (const h of handlers.get("session_start") ?? []) {
			await h({}, ctx);
		}
		const subagentTool = tools.get("subagent");
		assert.ok(subagentTool, "subagent tool must be registered");
		const callSubagent = (params: Record<string, unknown>) =>
			(subagentTool.execute as (...args: unknown[]) => Promise<Record<string, unknown>>)(
				"call-1",
				params,
				undefined,
				undefined,
				ctx,
			);

		const skillFlagsOf = (args: string[]) =>
			args.flatMap((a, i, arr) => (a === "--skill" && arr[i + 1] ? [arr[i + 1]] : []));

		// 1. Oracle with no explicit skills: zero baseline --skill flags and read-only default maxTurns (23 < coder's 35)
		const oracleRes = await callSubagent({ task: "Review architecture", role: "oracle" });
		const oracleRun = oracleRes.details as RunRecord & { maxTurns?: number };
		assert.equal(oracleRun.maxTurns, 23);
		assert.deepEqual(oracleRun.skills ?? [], []);

		const coderRes = await callSubagent({ task: "Implement fix", role: "coder" });
		const coderRun = coderRes.details as RunRecord & { maxTurns?: number };
		assert.equal(coderRun.maxTurns, 35);

		// 2. Oracle with an explicit custom skill: mounts only that explicit skill, no baseline skills
		const customSkill = path.join(dir, "oracle-custom-skill", "SKILL.md");
		await mkdir(path.dirname(customSkill), { recursive: true });
		await writeFile(customSkill, "---\nname: oracle-custom-skill\ndescription: test\n---\n", "utf8");
		const oracleWithSkillRes = await callSubagent({
			task: "Review architecture",
			role: "oracle",
			skills: [customSkill],
		});
		const oracleWithSkillRun = oracleWithSkillRes.details as RunRecord;
		assert.deepEqual(oracleWithSkillRun.skills, [customSkill]);

		await waitFor(() => spawner.spawned.length === 3);
		assert.deepEqual(skillFlagsOf(spawner.spawned[0]!.options.args), []);
		assert.deepEqual(skillFlagsOf(spawner.spawned[2]!.options.args), [customSkill]);

		for (const h of handlers.get("session_shutdown") ?? []) {
			await h({}, ctx);
		}
	});
});

test("Ticket 01: completing an oracle run does not satisfy the code-review gate", () => {
	const state = createDelegationState();
	const cfg = enforceConfig();
	recordFileMutation(state, cfg, "src/a.ts", 40, 100);
	recordFileMutation(state, cfg, "src/b.ts", 40, 110);
	assert.equal(state.reviewRequired, true);
	assert.equal(state.reviewVerified, false);

	recordChildSettled(
		state,
		cfg,
		{
			runId: "oracle-run-1",
			status: "completed",
			role: "oracle",
			startedAt: 150,
			finishedAt: 200,
		},
		null,
	);
	assert.equal(state.reviewVerified, false);
	assert.ok(evaluateCompletionGate(state, cfg).pending.includes("code-review"));
});

// --- Ticket 02: RoleSpec.enabled config and disabled-role enforcement ---

test("Ticket 02: RoleSpec.enabled defaults to true and merges across global and project configs with validation", async () => {
	for (const [name, spec] of Object.entries(DEFAULT_ROLES)) {
		assert.equal(spec.enabled, true, `DEFAULT_ROLES.${name}.enabled must default to true`);
	}

	await withTempDir(async (dir) => {
		const agentDir = path.join(dir, "agent");
		const projectDir = path.join(dir, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(path.join(projectDir, ".pi"), { recursive: true });

		// Global config disables oracle and defines a custom role with omitted enabled + one disabled custom role
		await writeFile(
			path.join(agentDir, DELEGATION_CONFIG_BASENAME),
			JSON.stringify({
				roles: {
					oracle: { enabled: false },
					"custom-active": { provider: "example", model: "m1", description: "Custom active" },
					"custom-disabled": { provider: "example", model: "m2", description: "Custom disabled", enabled: false },
				},
			}),
		);

		const globalOnly = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.equal(globalOnly.warnings.length, 0);
		assert.equal(globalOnly.config.roles.oracle?.enabled, false);
		assert.equal(globalOnly.config.roles.oracle?.configuredByUser, false);
		assert.equal(globalOnly.config.roles["custom-active"]?.enabled, true);
		assert.equal(globalOnly.config.roles["custom-disabled"]?.enabled, false);

		// Project config:
		// - omits oracle.enabled while setting thinking -> preserves global false
		// - re-enables custom-disabled -> overrides global false to true
		// - sets invalid non-boolean enabled on explore -> warns and preserves default true
		// - sets invalid non-boolean enabled on custom-new -> warns and defaults to true
		await writeFile(
			path.join(projectDir, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				delegation: {
					roles: {
						oracle: { thinking: "medium" },
						"custom-disabled": { enabled: true },
						explore: { enabled: "false" },
						"custom-new": { description: "New custom", enabled: 123 },
					},
				},
			}),
		);

		const merged = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.equal(merged.config.roles.oracle?.enabled, false);
		assert.equal(merged.config.roles.oracle?.thinking, "medium");
		assert.equal(merged.config.roles["custom-disabled"]?.enabled, true);
		assert.equal(merged.config.roles.explore?.enabled, true);
		assert.equal(merged.config.roles["custom-new"]?.enabled, true);
		assert.equal(merged.warnings.filter((w) => /enabled must be a boolean/.test(w)).length, 2);
	});
});

test("Ticket 02: formatDelegationSection omits disabled roles from Configured roles and renders deterministic Disabled roles", () => {
	const allEnabledSection = formatDelegationSection(DEFAULT_DELEGATION_CONFIG);
	assert.doesNotMatch(allEnabledSection, /^Disabled roles:/m);

	const cfgA: DelegationConfig = {
		...DEFAULT_DELEGATION_CONFIG,
		roles: {
			...DEFAULT_DELEGATION_CONFIG.roles,
			oracle: { ...DEFAULT_DELEGATION_CONFIG.roles.oracle!, enabled: false },
			research: { ...DEFAULT_DELEGATION_CONFIG.roles.research!, enabled: false },
		},
	};
	const cfgB: DelegationConfig = {
		...DEFAULT_DELEGATION_CONFIG,
		roles: {
			research: { ...DEFAULT_DELEGATION_CONFIG.roles.research!, enabled: false },
			explore: DEFAULT_DELEGATION_CONFIG.roles.explore!,
			oracle: { ...DEFAULT_DELEGATION_CONFIG.roles.oracle!, enabled: false },
			coder: DEFAULT_DELEGATION_CONFIG.roles.coder!,
			reviewer: DEFAULT_DELEGATION_CONFIG.roles.reviewer!,
			"security-reviewer": DEFAULT_DELEGATION_CONFIG.roles["security-reviewer"]!,
		},
	};

	const sectionA = formatDelegationSection(cfgA);
	assert.doesNotMatch(sectionA, /^- oracle \(/m);
	assert.doesNotMatch(sectionA, /^- research \(/m);
	assert.match(sectionA, /^- explore \(/m);
	assert.match(sectionA, /^Disabled roles: oracle, research$/m);
	// Cache stability: repeated calls and different disabled-role insertion orders yield identical Disabled roles line
	assert.equal(sectionA, formatDelegationSection(cfgA));
	const disabledLineA = sectionA.match(/^Disabled roles:.*$/m)?.[0];
	const disabledLineB = formatDelegationSection(cfgB).match(/^Disabled roles:.*$/m)?.[0];
	assert.equal(disabledLineA, "Disabled roles: oracle, research");
	assert.equal(disabledLineB, disabledLineA);
});

test("Ticket 02: evaluateSubagentCall blocks disabled role in enforce, warns in warn, and bypasses in off (single and tasks[])", () => {
	const disabledRoles = {
		...DEFAULT_DELEGATION_CONFIG.roles,
		oracle: { ...DEFAULT_DELEGATION_CONFIG.roles.oracle!, enabled: false },
	};

	// enforce mode: single-task and tasks[] both block with actionable /delegation enable <role> error
	const enforceCfg: DelegationConfig = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce", roles: disabledRoles };
	const enforceState = createDelegationState();
	resetTurnState(enforceState, classifyTurn("Design migration", enforceCfg));

	const singleEnforce = evaluateSubagentCall(enforceState, enforceCfg, { role: "oracle", task: "Review plan" });
	assert.equal(singleEnforce.allowed, false);
	assert.equal(singleEnforce.kind, "disabled-role");
	assert.match(singleEnforce.reason ?? "", /oracle/);
	assert.match(singleEnforce.reason ?? "", /\/delegation enable oracle/);
	assert.equal(singleEnforce.patches.length, 0);

	const fanoutEnforce = evaluateSubagentCall(enforceState, enforceCfg, {
		tasks: [
			{ id: "t1", role: "explore", task: "Search files" },
			{ id: "t2", role: "oracle", task: "Second opinion" },
		],
	});
	assert.equal(fanoutEnforce.allowed, false);
	assert.equal(fanoutEnforce.kind, "disabled-role");
	assert.match(fanoutEnforce.reason ?? "", /oracle/);
	assert.match(fanoutEnforce.reason ?? "", /\/delegation enable oracle/);
	assert.equal(fanoutEnforce.patches.length, 0);

	// warn mode: single-task and tasks[] emit warning naming disabled role and allow call + patch
	const warnCfg: DelegationConfig = { ...DEFAULT_DELEGATION_CONFIG, mode: "warn", roles: disabledRoles };
	const warnState = createDelegationState();
	resetTurnState(warnState, classifyTurn("Design migration", warnCfg));

	const singleWarn = evaluateSubagentCall(warnState, warnCfg, { role: "oracle", task: "Review plan" });
	assert.equal(singleWarn.allowed, true);
	assert.equal(singleWarn.kind, "disabled-role");
	assert.equal(singleWarn.warnings.length, 1);
	assert.match(singleWarn.warnings[0] ?? "", /oracle/);
	assert.equal(singleWarn.patches.length, 1);
	assert.equal(singleWarn.patches[0]?.role, "oracle");

	const fanoutWarn = evaluateSubagentCall(warnState, warnCfg, {
		tasks: [
			{ id: "t1", role: "explore", task: "Search files" },
			{ id: "t2", role: "oracle", task: "Second opinion" },
		],
	});
	assert.equal(fanoutWarn.allowed, true);
	assert.equal(fanoutWarn.kind, "disabled-role");
	assert.equal(fanoutWarn.warnings.length, 1);
	assert.match(fanoutWarn.warnings[0] ?? "", /oracle/);
	assert.equal(fanoutWarn.patches.length, 2);

	// off mode: bypasses disabled-role check (allowed, no warnings)
	const offCfg: DelegationConfig = { ...DEFAULT_DELEGATION_CONFIG, mode: "off", roles: disabledRoles };
	const offState = createDelegationState();
	resetTurnState(offState, classifyTurn("Design migration", offCfg));

	const singleOff = evaluateSubagentCall(offState, offCfg, { role: "oracle", task: "Review plan" });
	assert.equal(singleOff.allowed, true);
	assert.equal(singleOff.warnings.length, 0);
	assert.equal(singleOff.reason, undefined);
	assert.equal(singleOff.patches.length, 1);

	const fanoutOff = evaluateSubagentCall(offState, offCfg, {
		tasks: [
			{ id: "t1", role: "explore", task: "Search files" },
			{ id: "t2", role: "oracle", task: "Second opinion" },
		],
	});
	assert.equal(fanoutOff.allowed, true);
	assert.equal(fanoutOff.warnings.length, 0);
	assert.equal(fanoutOff.reason, undefined);
	assert.equal(fanoutOff.patches.length, 2);
});

// --- Ticket 03: /delegation enable/disable role toggles ---

test("Ticket 03: /delegation disable and enable toggle built-in and custom roles for the session without writing to disk", async () => {
	await withTempDir(async (cwd) => {
		const agentDir = process.env.PI_CODING_AGENT_DIR!;
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		const projectConfigPath = path.join(cwd, ".pi", "orchestrator.json");
		const initialProjectConfig = JSON.stringify(
			{
				version: 1,
				delegation: {
					roles: {
						designer: { provider: "custom-prov", model: "custom-model", description: "Custom designer role" },
					},
				},
			},
			null,
			2,
		);
		await writeFile(projectConfigPath, initialProjectConfig);

		const host = await startOrchestrator(cwd);

		// Invalid args and deprecated autonomous-frontier show updated usage text
		await host.runCommand("delegation", "bogus");
		assert.equal(
			String(host.messages.at(-1)?.message.content ?? ""),
			"Usage: /delegation [enforce | warn | off | direct | enable <role> | disable <role> | reset | --json]",
		);
		await host.runCommand("delegation", "autonomous-frontier");
		assert.equal(
			String(host.messages.at(-1)?.message.content ?? ""),
			"Usage: /delegation [enforce | warn | off | direct | enable <role> | disable <role> | reset | --json]",
		);

		// Disable built-in role
		await host.runCommand("delegation", "disable oracle");
		assert.match(String(host.messages.at(-1)?.message.content ?? ""), /Role "oracle" disabled for this session/);

		// Disable custom role with uppercase subcommand and surrounding whitespace
		await host.runCommand("delegation", "  DISABLE   designer  ");
		assert.match(String(host.messages.at(-1)?.message.content ?? ""), /Role "designer" disabled for this session/);

		// Status output surfaces per-role enabled/disabled state and session override annotations
		await host.runCommand("delegation");
		const statusDisabled = String(host.messages.at(-1)?.message.content ?? "");
		assert.match(statusDisabled, /- oracle:.*\(disabled, session override,/);
		assert.match(statusDisabled, /- designer:.*\(disabled, session override,/);
		assert.match(statusDisabled, /- explore:.*\(enabled,/);
		assert.doesNotMatch(statusDisabled, /- explore:.*session override/);

		// --json surfaces effective enabled state and sorted disabledRoles
		await host.runCommand("delegation", "--json");
		const jsonDisabled = JSON.parse(String(host.messages.at(-1)?.message.content ?? "")) as {
			disabledRoles?: string[];
			sessionRoleEnabledOverrides?: Record<string, boolean>;
			roles: Record<string, { enabled?: boolean }>;
		};
		assert.equal(jsonDisabled.roles.oracle?.enabled, false);
		assert.equal(jsonDisabled.roles.designer?.enabled, false);
		assert.equal(jsonDisabled.roles.explore?.enabled, true);
		assert.deepEqual(jsonDisabled.disabledRoles, ["designer", "oracle"]);
		assert.deepEqual(jsonDisabled.sessionRoleEnabledOverrides, { oracle: false, designer: false });

		// Re-enable oracle
		await host.runCommand("delegation", "EnAbLe oracle");
		assert.match(String(host.messages.at(-1)?.message.content ?? ""), /Role "oracle" enabled for this session/);

		await host.runCommand("delegation", "--json");
		const jsonReenabled = JSON.parse(String(host.messages.at(-1)?.message.content ?? "")) as {
			disabledRoles?: string[];
			roles: Record<string, { enabled?: boolean }>;
		};
		assert.equal(jsonReenabled.roles.oracle?.enabled, true);
		assert.equal(jsonReenabled.roles.designer?.enabled, false);
		assert.deepEqual(jsonReenabled.disabledRoles, ["designer"]);

		// Verify no config file on disk was written or mutated
		const { readFile } = await import("node:fs/promises");
		assert.equal(await readFile(projectConfigPath, "utf8"), initialProjectConfig);
		const globalConfigPath = path.join(agentDir, DELEGATION_CONFIG_BASENAME);
		await assert.rejects(readFile(globalConfigPath, "utf8"), { code: "ENOENT" });
	});
});

test("Ticket 03: /delegation enable/disable rejects unknown or missing role names with configured roles list", async () => {
	await withTempDir(async (cwd) => {
		const host = await startOrchestrator(cwd);

		await host.runCommand("delegation", "disable nonexistent");
		const unknownMsg = String(host.messages.at(-1)?.message.content ?? "");
		assert.match(unknownMsg, /Unknown role "nonexistent"/);
		assert.match(unknownMsg, /explore/);
		assert.match(unknownMsg, /oracle/);

		await host.runCommand("delegation", "enable");
		const missingMsg = String(host.messages.at(-1)?.message.content ?? "");
		assert.match(missingMsg, /Role name is required/i);
		assert.match(missingMsg, /explore/);
		assert.match(missingMsg, /oracle/);
	});
});

test("Ticket 03: /delegation role toggles immediately affect the mode delta and subagent tool_call", async () => {
	await withTempDir(async (cwd) => {
		const host = await startOrchestrator(cwd);

		await host.runCommand("delegation", "disable oracle");

		const sectionsDisabled: Record<string, string> = {};
		await runPrompt(host, "Design architecture", sectionsDisabled);
		const disabledSection = lastModeDelivery(host).payload.section ?? "";
		assert.doesNotMatch(disabledSection, /^- oracle \(/m);
		assert.match(disabledSection, /^Disabled roles: oracle$/m);
		assert.deepEqual(sectionsDisabled, {});

		const blocked = await host.fire("tool_call", {
			toolName: "subagent",
			input: { role: "oracle", task: "Review architecture" },
		});
		assert.equal((blocked as { block?: boolean } | undefined)?.block, true);
		assert.match(String((blocked as { reason?: string } | undefined)?.reason ?? ""), /\/delegation enable oracle/);

		await host.runCommand("delegation", "enable oracle");

		const sectionsEnabled: Record<string, string> = {};
		await runPrompt(host, "Design architecture", sectionsEnabled);
		const enabledSection = lastModeDelivery(host).payload.section ?? "";
		assert.match(enabledSection, /^- oracle \(/m);
		assert.doesNotMatch(enabledSection, /^Disabled roles:/m);
		assert.deepEqual(sectionsEnabled, {});

		const allowed = await host.fire("tool_call", {
			toolName: "subagent",
			input: { role: "oracle", task: "Review architecture" },
		});
		assert.equal(allowed, undefined);
	});
});

// --- PR #22 Ticket 01: Prototype pollution hardening & case normalization ---

test("PR #22 Ticket 01: evaluateSubagentCall rejects prototype keys as unknown-role even on plain object role maps", () => {
	const state = createDelegationState();
	const plainRolesConfig = {
		...enforceConfig(),
		roles: { ...DEFAULT_ROLES },
	};
	const warnConfig = {
		...plainRolesConfig,
		mode: "warn" as const,
	};

	for (const key of ["__proto__", "constructor", "toString", "valueOf", "prototype", "Constructor", "TOSTRING"]) {
		const enforceRes = evaluateSubagentCall(state, plainRolesConfig, { role: key, task: "Inspect" });
		assert.equal(enforceRes.allowed, false, `enforce must reject "${key}"`);
		assert.equal(enforceRes.kind, "unknown-role", `enforce must classify "${key}" as unknown-role`);

		const warnRes = evaluateSubagentCall(state, warnConfig, { role: key, task: "Inspect" });
		assert.equal(warnRes.allowed, true, `warn allows but records warning for "${key}"`);
		assert.equal(warnRes.kind, "unknown-role", `warn must classify "${key}" as unknown-role`);
		assert.ok(warnRes.warnings.length > 0, `warn must emit warning for "${key}"`);
	}
});

test("PR #22 Ticket 01: mergeRoleOverride rejects reserved prototype keys and normalizes mixed-case role keys", async () => {
	await withTempDir(async (dir) => {
		const agentDir = path.join(dir, "agent");
		await mkdir(agentDir, { recursive: true });

		// Raw JSON string ensures "__proto__" is parsed as an own property in JSON
		const rawJson = `{
			"roles": {
				"__proto__": { "enabled": false, "provider": "evil" },
				"constructor": { "enabled": false, "model": "evil" },
				"prototype": { "enabled": false },
				"Oracle": { "thinking": "low" },
				"CustomRole": { "provider": "example", "model": "m1", "description": "Custom mixed" }
			}
		}`;
		await writeFile(path.join(agentDir, DELEGATION_CONFIG_BASENAME), rawJson, "utf8");

		const read = readDelegationConfig(dir, { agentDir, env: {} });
		assert.equal(Object.getPrototypeOf(read.config.roles), null, "config.roles must have null prototype");
		assert.equal(Object.hasOwn(read.config.roles, "__proto__"), false);
		assert.equal(Object.hasOwn(read.config.roles, "constructor"), false);
		assert.equal(Object.hasOwn(read.config.roles, "prototype"), false);
		assert.equal(({} as Record<string, unknown>).provider, undefined, "Object.prototype must not be polluted");

		assert.ok(read.warnings.some((w) => w.includes("__proto__")), "must warn on __proto__");
		assert.ok(read.warnings.some((w) => w.includes("constructor")), "must warn on constructor");
		assert.ok(read.warnings.some((w) => w.includes("prototype")), "must warn on prototype");

		// Mixed-case "Oracle" merges into canonical "oracle"
		assert.equal(Object.hasOwn(read.config.roles, "Oracle"), false);
		assert.equal(read.config.roles.oracle?.thinking, "low");
		assert.equal(read.config.roles.oracle?.inheritModel, true);

		// Mixed-case custom role is normalized to lowercase
		assert.equal(Object.hasOwn(read.config.roles, "CustomRole"), false);
		assert.equal(read.config.roles.customrole?.provider, "example");
		assert.equal(read.config.roles.customrole?.model, "m1");
	});
});

test("PR #22 Ticket 01: evaluateSubagentCall normalizes mixed-case role names across routing, tools, and disabled checks", () => {
	const state = createDelegationState();
	const cfg = enforceConfig();
	const evalOracle = evaluateSubagentCall(state, cfg, {
		role: " Oracle ",
		task: "Review architecture",
	});
	assert.equal(evalOracle.allowed, true);
	assert.equal(evalOracle.patches[0]?.role, "oracle");
	assert.equal(evalOracle.patches[0]?.provider, undefined);
	assert.equal(evalOracle.patches[0]?.model, undefined);
	assert.deepEqual(evalOracle.patches[0]?.tools, ["read", "grep", "find", "ls", "bash"]);

	const evalCoder = evaluateSubagentCall(state, cfg, {
		role: "CODER",
		task: "Implement feature",
	});
	assert.equal(evalCoder.allowed, true);
	assert.equal(evalCoder.patches[0]?.role, "coder");
	assert.equal(evalCoder.patches[0]?.thinking, "high");

	const disabledCfg = {
		...cfg,
		roles: {
			...cfg.roles,
			oracle: { ...cfg.roles.oracle!, enabled: false },
		},
	};
	const blockedDisabled = evaluateSubagentCall(state, disabledCfg, {
		role: "Oracle",
		task: "Review architecture",
	});
	assert.equal(blockedDisabled.allowed, false);
	assert.equal(blockedDisabled.kind, "disabled-role");
});

test("PR #22 Ticket 01: getRoleBaselineSkills rejects prototype keys and normalizes role case", () => {
	for (const key of ["__proto__", "constructor", "toString", "valueOf", "prototype", "Constructor"]) {
		assert.deepEqual(getRoleBaselineSkills(key), [], `prototype key "${key}" must return []`);
	}
	assert.deepEqual(getRoleBaselineSkills("Coder"), ["tdd", "commit", "prove-it-works"]);
	assert.deepEqual(getRoleBaselineSkills(" REVIEWER "), ["review-change"]);
	assert.deepEqual(getRoleBaselineSkills("Security-Reviewer"), ["interrogate"]);
	assert.deepEqual(getRoleBaselineSkills("Oracle"), []);
});

test("PR #22 Ticket 01: untrusted project .pi/orchestrator.json attempting to toggle enabled is ignored", async () => {
	await withTempDir(async (dir) => {
		const agentDir = path.join(dir, "agent");
		const projectDir = path.join(dir, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(path.join(projectDir, ".pi"), { recursive: true });

		await writeFile(
			path.join(projectDir, ".pi", "orchestrator.json"),
			JSON.stringify({
				delegation: {
					roles: {
						oracle: { enabled: false },
						coder: { enabled: false },
					},
				},
			}),
			"utf8",
		);

		const untrustedDefault = readDelegationConfig(projectDir, { agentDir, env: {} });
		assert.equal(untrustedDefault.config.roles.oracle?.enabled, true);
		assert.equal(untrustedDefault.config.roles.coder?.enabled, true);

		const untrustedExplicit = readDelegationConfig(projectDir, { agentDir, env: {}, trusted: false });
		assert.equal(untrustedExplicit.config.roles.oracle?.enabled, true);
		assert.equal(untrustedExplicit.config.roles.coder?.enabled, true);

		const trusted = readDelegationConfig(projectDir, { agentDir, env: {}, trusted: true });
		assert.equal(trusted.config.roles.oracle?.enabled, false);
		assert.equal(trusted.config.roles.coder?.enabled, false);
	});
});

test("PR #22 Ticket 02: evaluateSubagentCall enforces read-only tools for oracle, explore, and research", () => {
	const state = createDelegationState();
	const cfg = enforceConfig();

	// Enforce mode rejects mutating or disallowed tools on single and tasks[] calls
	for (const role of ["oracle", "explore", "research"] as const) {
		const singleRejected = evaluateSubagentCall(state, cfg, {
			role,
			tools: ["read", "edit", "write", "bash"],
			task: "Inspect",
		});
		assert.equal(singleRejected.allowed, false);
		assert.equal(singleRejected.kind, "read-only-tools");
		assert.match(singleRejected.reason ?? "", /read-only role/i);

		const fanoutRejected = evaluateSubagentCall(state, cfg, {
			tasks: [
				{ role: "coder", task: "Edit file" },
				{ role, tools: ["read", "write"], task: "Inspect" },
			],
		});
		assert.equal(fanoutRejected.allowed, false);
		assert.equal(fanoutRejected.kind, "read-only-tools");
	}

	// Enforce mode allows valid read-only subset without overriding it
	const subsetRes = evaluateSubagentCall(state, cfg, {
		role: "oracle",
		tools: ["read", "grep"],
		task: "Inspect",
	});
	assert.equal(subsetRes.allowed, true);
	assert.equal(subsetRes.patches[0]?.tools, undefined);

	// Enforce mode clamps empty tools[] so --tools is never omitted
	const emptyToolsRes = evaluateSubagentCall(state, cfg, {
		role: "oracle",
		tools: [],
		task: "Inspect",
	});
	assert.equal(emptyToolsRes.allowed, true);
	assert.deepEqual(emptyToolsRes.patches[0]?.tools, ["read", "grep", "find", "ls", "bash"]);

	// Warn mode warns and clamps disallowed tools to the allowed read-only intersection
	const warnCfg: DelegationConfig = { ...DEFAULT_DELEGATION_CONFIG, mode: "warn" };
	const warnInput = {
		role: "oracle",
		tools: ["read", "edit", "write", "bash"],
		task: "Inspect",
	};
	const warnRes = evaluateSubagentCall(state, warnCfg, warnInput);
	assert.equal(warnRes.allowed, true);
	assert.equal(warnRes.kind, "read-only-tools");
	assert.match(warnRes.reason ?? "", /read-only role "oracle"/i);
	assert.deepEqual(warnRes.patches[0]?.tools, ["read", "bash"]);
});

test("PR #22 Ticket 02: delegation runtime blocks read-only subagent mutating tools at evaluation and worker runtime", async () => {
	await withTempDir(async (cwd) => {
		// Parent mode blocks subagent({ role: "oracle", tools: ["read", "edit", "write", "bash"] })
		const parentHost = await startOrchestrator(cwd);
		await runPrompt(parentHost, "Review architecture");

		const parentBlocked = (await parentHost.fire("tool_call", {
			toolName: "subagent",
			toolCallId: "tc-parent-1",
			input: {
				role: "oracle",
				tools: ["read", "edit", "write", "bash"],
				task: "Review plan",
			},
		})) as { block?: boolean; reason?: string } | undefined;
		assert.equal(parentBlocked?.block, true);
		assert.match(parentBlocked?.reason ?? "", /read-only role "oracle"/i);

		// Worker mode blocks write and edit for oracle, explore, and research
		for (const role of ["oracle", "explore", "research"] as const) {
			await withEnv({ PI_SUBAGENT_ROLE: role }, async () => {
				const workerHost = await startOrchestrator(cwd, { role: "worker" });

				for (const toolName of ["write", "edit"] as const) {
					const res = (await workerHost.fire("tool_call", {
						toolName,
						toolCallId: `tc-${role}-${toolName}`,
						input: { path: "src/foo.ts" },
					})) as { block?: boolean; reason?: string } | undefined;
					assert.equal(res?.block, true, `${role} worker must block ${toolName}`);
					assert.match(res?.reason ?? "", new RegExp(`Blocked in ${role} worker.*${toolName}`, "i"));
				}

				assert.equal(
					await workerHost.fire("tool_call", {
						toolName: "read",
						toolCallId: `tc-${role}-read`,
						input: { path: "README.md" },
					}),
					undefined,
				);
			});
		}
	});
});

// --- PR #22 Ticket 03: Gate deadlocks, disabled-role consistency, and oracle overrides ---

test("PR #22 Ticket 03: evaluateCompletionGate avoids contradictory subagent prompts when coder, reviewer, or security-reviewer are disabled", () => {
	// 1. coder disabled with tests pending -> still satisfiable via direct parent bash in enforce mode
	const coderDisabledCfg: DelegationConfig = {
		...DEFAULT_DELEGATION_CONFIG,
		mode: "enforce",
		roles: {
			...DEFAULT_DELEGATION_CONFIG.roles,
			coder: { ...DEFAULT_DELEGATION_CONFIG.roles.coder!, enabled: false },
		},
	};
	const testsState = createDelegationState();
	testsState.testsRequired = true;
	const testsGate = evaluateCompletionGate(testsState, coderDisabledCfg);
	assert.deepEqual(testsGate.pending, ["tests"]);
	assert.deepEqual(testsGate.satisfiablePending, ["tests"]);
	assert.equal(testsGate.blockedByDisabledRoles, false);
	assert.deepEqual(testsGate.disabledRoles, []);
	assert.doesNotMatch(testsGate.reason, /subagent\(\{\s*role:\s*"coder"/);
	assert.match(testsGate.reason, /run verification tests directly via bash/);

	// 2. reviewer disabled with small diff (within self-review limits) -> allows orchestrator_record_review without suggesting subagent({ role: "reviewer" })
	const reviewerDisabledCfg: DelegationConfig = {
		...DEFAULT_DELEGATION_CONFIG,
		mode: "enforce",
		roles: {
			...DEFAULT_DELEGATION_CONFIG.roles,
			reviewer: { ...DEFAULT_DELEGATION_CONFIG.roles.reviewer!, enabled: false },
		},
	};
	const smallReviewState = createDelegationState();
	smallReviewState.reviewRequired = true;
	smallReviewState.dirtyReviewFiles.add("/repo/src/a.ts");
	smallReviewState.dirtyReviewLines = 10;
	const smallReviewGate = evaluateCompletionGate(smallReviewState, reviewerDisabledCfg);
	assert.deepEqual(smallReviewGate.pending, ["code-review"]);
	assert.equal(smallReviewGate.blockedByDisabledRoles, false);
	assert.deepEqual(smallReviewGate.disabledRoles, []);
	assert.doesNotMatch(smallReviewGate.reason, /subagent\(\{\s*role:\s*"reviewer"/);
	assert.match(smallReviewGate.reason, /orchestrator_record_review/);

	// 3. reviewer disabled with large diff (exceeds self-review limits) -> blockedByDisabledRoles: true
	const largeReviewState = createDelegationState();
	largeReviewState.reviewRequired = true;
	largeReviewState.dirtyReviewFiles.add("/repo/src/a.ts");
	largeReviewState.dirtyReviewLines = coderDisabledCfg.selfReviewMaxLines + 20;
	const largeReviewGate = evaluateCompletionGate(largeReviewState, reviewerDisabledCfg);
	assert.deepEqual(largeReviewGate.pending, ["code-review"]);
	assert.equal(largeReviewGate.blockedByDisabledRoles, true);
	assert.deepEqual(largeReviewGate.disabledRoles, ["reviewer"]);
	assert.doesNotMatch(largeReviewGate.reason, /subagent\(\{\s*role:\s*"reviewer"/);
	assert.match(largeReviewGate.reason, /\/delegation enable reviewer/);
	assert.match(largeReviewGate.reason, /\/gate override/);

	// 4. security-reviewer disabled with security-sensitive diff -> blockedByDisabledRoles: true
	const secDisabledCfg: DelegationConfig = {
		...DEFAULT_DELEGATION_CONFIG,
		mode: "enforce",
		roles: {
			...DEFAULT_DELEGATION_CONFIG.roles,
			"security-reviewer": { ...DEFAULT_DELEGATION_CONFIG.roles["security-reviewer"]!, enabled: false },
		},
	};
	const secState = createDelegationState();
	secState.reviewRequired = true;
	secState.securitySensitiveDirty = true;
	secState.dirtyReviewFiles.add("/repo/src/auth.ts");
	secState.dirtyReviewLines = 5;
	const secGate = evaluateCompletionGate(secState, secDisabledCfg);
	assert.deepEqual(secGate.pending, ["code-review"]);
	assert.equal(secGate.blockedByDisabledRoles, true);
	assert.deepEqual(secGate.disabledRoles, ["security-reviewer"]);
	assert.doesNotMatch(secGate.reason, /subagent\(\{\s*role:\s*"security-reviewer"/);
	assert.match(secGate.reason, /\/delegation enable security-reviewer/);
	assert.match(secGate.reason, /\/gate override/);
});

test("PR #22 Ticket 03: formatDelegationSection and formatTurnDirective avoid contradictory prompts when gate-critical roles are disabled", () => {
	const coderDisabledCfg: DelegationConfig = {
		...DEFAULT_DELEGATION_CONFIG,
		mode: "enforce",
		roles: {
			...DEFAULT_DELEGATION_CONFIG.roles,
			coder: { ...DEFAULT_DELEGATION_CONFIG.roles.coder!, enabled: false },
		},
	};
	const coderSection = formatDelegationSection(coderDisabledCfg);
	assert.match(coderSection, /Disabled roles: coder/);
	assert.match(coderSection, /Disabled gate-critical roles in enforce mode \(coder\)/);
	assert.doesNotMatch(coderSection, /run real test\/lint\/build commands in `coder`/);
	assert.doesNotMatch(coderSection, /route adapted skills' inline edit\/test\/build steps through `subagent\(\{ role: "coder" \}\)`/);
	assert.match(coderSection, /\/delegation enable coder/);

	const implState = createDelegationState();
	resetTurnState(implState, classifyTurn("Implement new endpoint", coderDisabledCfg));
	const implDirective = formatTurnDirective(implState, coderDisabledCfg);
	assert.doesNotMatch(implDirective, /code\/test execution to `coder`/);
	assert.match(implDirective, /\/delegation enable coder/);

	const secDisabledCfg: DelegationConfig = {
		...DEFAULT_DELEGATION_CONFIG,
		mode: "enforce",
		roles: {
			...DEFAULT_DELEGATION_CONFIG.roles,
			"security-reviewer": { ...DEFAULT_DELEGATION_CONFIG.roles["security-reviewer"]!, enabled: false },
		},
	};
	const secState = createDelegationState();
	resetTurnState(secState, classifyTurn("Audit auth token vulnerability", secDisabledCfg));
	const secDirective = formatTurnDirective(secState, secDisabledCfg);
	assert.doesNotMatch(secDirective, /Delegate vulnerability inspection to `security-reviewer`/);
	assert.match(secDirective, /\/delegation enable security-reviewer/);
});

test("PR #22 Ticket 03: missing-role error excludes disabled roles, !direct bypasses disabled-role, and warn tasks[] reports all disabled roles", () => {
	const cfg: DelegationConfig = {
		...DEFAULT_DELEGATION_CONFIG,
		mode: "enforce",
		roles: {
			...DEFAULT_DELEGATION_CONFIG.roles,
			oracle: { ...DEFAULT_DELEGATION_CONFIG.roles.oracle!, enabled: false },
			research: { ...DEFAULT_DELEGATION_CONFIG.roles.research!, enabled: false },
		},
	};
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature", cfg));

	const missing = evaluateSubagentCall(state, cfg, { task: "Search" });
	assert.equal(missing.allowed, false);
	assert.equal(missing.kind, "missing-role");
	const validList = missing.reason?.match(/Valid roles: ([^.]+)\./)?.[1] ?? "";
	assert.ok(validList.length > 0);
	assert.doesNotMatch(validList, /\boracle\b/);
	assert.doesNotMatch(validList, /\bresearch\b/);
	assert.match(validList, /\bcoder\b/);
	assert.match(validList, /\bexplore\b/);

	// !direct bypasses disabled-role on single and tasks[] without warnings
	const directState = createDelegationState();
	resetTurnState(directState, classifyTurn("!direct Consult oracle and research", cfg));
	const directSingle = evaluateSubagentCall(directState, cfg, { role: "oracle", task: "Check plan" });
	assert.equal(directSingle.allowed, true);
	assert.equal(directSingle.warnings.length, 0);
	assert.equal(directSingle.patches[0]?.role, "oracle");

	const directFanout = evaluateSubagentCall(directState, cfg, {
		tasks: [
			{ id: "t1", role: "oracle", task: "Check plan" },
			{ id: "t2", role: "research", task: "Check docs" },
		],
	});
	assert.equal(directFanout.allowed, true);
	assert.equal(directFanout.warnings.length, 0);
	assert.equal(directFanout.patches.length, 2);

	// warn mode tasks[] with multiple disabled roles warns on every disabled role and still patches
	const warnCfg: DelegationConfig = { ...cfg, mode: "warn" };
	const warnState = createDelegationState();
	resetTurnState(warnState, classifyTurn("Implement feature", warnCfg));
	const warnFanout = evaluateSubagentCall(warnState, warnCfg, {
		tasks: [
			{ id: "t1", role: "oracle", task: "Check plan" },
			{ id: "t2", role: "explore", task: "Search" },
			{ id: "t3", role: "research", task: "Check docs" },
		],
	});
	assert.equal(warnFanout.allowed, true);
	assert.equal(warnFanout.kind, "disabled-role");
	assert.equal(warnFanout.warnings.length, 2);
	assert.match(warnFanout.warnings[0] ?? "", /oracle/);
	assert.match(warnFanout.warnings[1] ?? "", /research/);
	assert.equal(warnFanout.patches.length, 3);
});

test("PR #22 Ticket 03: user-configured explicit provider/model on oracle sets configuredByUser: true and skips silent fallback", async () => {
	await withTempDir(async (cwd) => {
		const agentDir = process.env.PI_CODING_AGENT_DIR!;
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({
				delegation: {
					roles: {
						oracle: {
							provider: "custom-provider",
							model: "custom-oracle-model",
						},
					},
				},
			}),
			"utf8",
		);

		const read = readDelegationConfig(cwd, { trusted: true, agentDir });
		const oracle = read.config.roles.oracle;
		assert.ok(oracle);
		assert.equal(oracle.configuredByUser, true);
		assert.equal(oracle.provider, "custom-provider");
		assert.equal(oracle.model, "custom-oracle-model");

		const state = createDelegationState();
		resetTurnState(state, classifyTurn("Consult oracle", read.config));
		const evalResult = evaluateSubagentCall(
			state,
			read.config,
			{ role: "oracle", task: "Stress-test spec" },
			{ canUseModel: () => false },
		);
		assert.equal(evalResult.allowed, true);
		assert.equal(evalResult.fallbackWarnings.length, 0);
		assert.equal(evalResult.patches[0]?.provider, "custom-provider");
		assert.equal(evalResult.patches[0]?.model, "custom-oracle-model");
	});
});

test("PR #22 review fix: unknownReason omits disabled roles from Known roles and handles all-disabled", () => {
	const state = createDelegationState();
	const cfg = enforceConfig();
	const partialDisabledCfg: DelegationConfig = {
		...cfg,
		roles: {
			...cfg.roles,
			oracle: { ...cfg.roles.oracle, enabled: false },
			research: { ...cfg.roles.research, enabled: false },
		},
	};

	const enforceUnknown = evaluateSubagentCall(state, partialDisabledCfg, {
		role: "nonexistent",
		task: "Inspect",
	});
	assert.equal(enforceUnknown.allowed, false);
	assert.equal(enforceUnknown.kind, "unknown-role");
	assert.match(enforceUnknown.reason ?? "", /Known roles: coder, explore, reviewer, security-reviewer\./);
	assert.doesNotMatch(enforceUnknown.reason ?? "", /\boracle\b/);
	assert.doesNotMatch(enforceUnknown.reason ?? "", /\bresearch\b/);

	const warnUnknown = evaluateSubagentCall(
		state,
		{ ...partialDisabledCfg, mode: "warn" },
		{ role: "nonexistent", task: "Inspect" },
	);
	assert.equal(warnUnknown.allowed, true);
	assert.equal(warnUnknown.kind, "unknown-role");
	assert.doesNotMatch(warnUnknown.reason ?? "", /\boracle\b/);
	assert.doesNotMatch(warnUnknown.reason ?? "", /\bresearch\b/);

	const allDisabledCfg: DelegationConfig = {
		...cfg,
		roles: Object.fromEntries(
			Object.entries(cfg.roles).map(([name, spec]) => [
				name,
				{ ...spec, enabled: false },
			]),
		),
	};
	const allDisabledUnknown = evaluateSubagentCall(state, allDisabledCfg, {
		role: "nonexistent",
		task: "Inspect",
	});
	assert.equal(allDisabledUnknown.allowed, false);
	assert.equal(allDisabledUnknown.kind, "unknown-role");
	assert.match(allDisabledUnknown.reason ?? "", /No roles are currently enabled/);
	assert.doesNotMatch(allDisabledUnknown.reason ?? "", /Known roles:/);
});

test("PR #22 review fix: read-only role configured with only mutating tools never omits or empties patch.tools", () => {
	const state = createDelegationState();
	const expectedFallback = ["read", "grep", "find", "ls", "bash"];

	for (const role of ["explore", "research", "oracle"] as const) {
		const mutatingRoleCfg: DelegationConfig = {
			...enforceConfig(),
			roles: {
				...DEFAULT_DELEGATION_CONFIG.roles,
				[role]: {
					...DEFAULT_DELEGATION_CONFIG.roles[role],
					tools: ["write", "edit"],
				},
			},
		};

		// Caller omits tools: patch.tools must fall back to read-only defaults (never undefined/[])
		const omittedRes = evaluateSubagentCall(state, mutatingRoleCfg, {
			role,
			task: "Inspect codebase",
		});
		assert.equal(omittedRes.allowed, true);
		assert.deepEqual(omittedRes.patches[0]?.tools, expectedFallback);

		// Caller passes empty tools[]: patch.tools must fall back to read-only defaults
		const emptyRes = evaluateSubagentCall(state, mutatingRoleCfg, {
			role,
			tools: [],
			task: "Inspect codebase",
		});
		assert.equal(emptyRes.allowed, true);
		assert.deepEqual(emptyRes.patches[0]?.tools, expectedFallback);

		// Caller passes ["write", "edit"] in enforce mode: rejected with read-only-tools and non-empty allowed list
		const enforceMutatingRes = evaluateSubagentCall(state, mutatingRoleCfg, {
			role,
			tools: ["write", "edit"],
			task: "Inspect codebase",
		});
		assert.equal(enforceMutatingRes.allowed, false);
		assert.equal(enforceMutatingRes.kind, "read-only-tools");
		assert.match(enforceMutatingRes.reason ?? "", /Allowed tools: read, grep, find, ls, bash\./);

		// Caller passes ["write", "edit"] in warn and off modes: clamped to read-only defaults (never [])
		for (const mode of ["warn", "off"] as const) {
			const modeCfg: DelegationConfig = { ...mutatingRoleCfg, mode };
			const modeRes = evaluateSubagentCall(state, modeCfg, {
				role,
				tools: ["write", "edit"],
				task: "Inspect codebase",
			});
			assert.equal(modeRes.allowed, true);
			assert.deepEqual(modeRes.patches[0]?.tools, expectedFallback);
		}
	}
});

test("PR #22 hardening T01: evaluateCompletionGate tracks per-gate satisfiability when only a subset of gate-critical roles are disabled", () => {
	const disableRole = (role: "coder" | "reviewer" | "security-reviewer"): DelegationConfig => ({
		...DEFAULT_DELEGATION_CONFIG,
		mode: "enforce",
		roles: {
			...DEFAULT_DELEGATION_CONFIG.roles,
			[role]: { ...DEFAULT_DELEGATION_CONFIG.roles[role]!, enabled: false },
		},
	});

	// 0. No pending gates
	const cleanGate = evaluateCompletionGate(createDelegationState(), DEFAULT_DELEGATION_CONFIG);
	assert.deepEqual(cleanGate.pending, []);
	assert.deepEqual(cleanGate.satisfiablePending, []);
	assert.equal(cleanGate.blockedByDisabledRoles, false);

	// 1. coder disabled, reviewer enabled -> tests (via bash) and code-review still satisfiable
	const coderDisabledReviewEnabled = createDelegationState();
	coderDisabledReviewEnabled.testsRequired = true;
	coderDisabledReviewEnabled.reviewRequired = true;
	coderDisabledReviewEnabled.dirtyReviewFiles.add("/repo/src/a.ts");
	coderDisabledReviewEnabled.dirtyReviewLines = 10;
	const g1 = evaluateCompletionGate(coderDisabledReviewEnabled, disableRole("coder"));
	assert.deepEqual(g1.pending, ["tests", "code-review"]);
	assert.deepEqual(g1.satisfiablePending, ["tests", "code-review"]);
	assert.deepEqual(g1.disabledRoles, []);
	assert.equal(g1.blockedByDisabledRoles, false);

	// 2. coder AND reviewer disabled, small diff -> tests (via bash) and code-review (via orchestrator_record_review) satisfiable
	const bothDisabledSmallCfg: DelegationConfig = {
		...DEFAULT_DELEGATION_CONFIG,
		mode: "enforce",
		roles: {
			...DEFAULT_DELEGATION_CONFIG.roles,
			coder: { ...DEFAULT_DELEGATION_CONFIG.roles.coder!, enabled: false },
			reviewer: { ...DEFAULT_DELEGATION_CONFIG.roles.reviewer!, enabled: false },
		},
	};
	const g2 = evaluateCompletionGate(coderDisabledReviewEnabled, bothDisabledSmallCfg);
	assert.deepEqual(g2.pending, ["tests", "code-review"]);
	assert.deepEqual(g2.satisfiablePending, ["tests", "code-review"]);
	assert.deepEqual(g2.disabledRoles, []);
	assert.equal(g2.blockedByDisabledRoles, false);

	// 3. security-reviewer disabled, coder enabled, security-sensitive diff -> tests still satisfiable
	const secDisabledTestsPending = createDelegationState();
	secDisabledTestsPending.testsRequired = true;
	secDisabledTestsPending.reviewRequired = true;
	secDisabledTestsPending.securitySensitiveDirty = true;
	secDisabledTestsPending.dirtyReviewFiles.add("/repo/src/auth.ts");
	secDisabledTestsPending.dirtyReviewLines = 5;
	const g3 = evaluateCompletionGate(secDisabledTestsPending, disableRole("security-reviewer"));
	assert.deepEqual(g3.pending, ["tests", "code-review"]);
	assert.deepEqual(g3.satisfiablePending, ["tests"]);
	assert.deepEqual(g3.disabledRoles, ["security-reviewer"]);
	assert.equal(g3.blockedByDisabledRoles, false);

	// 4. coder AND reviewer disabled, large diff -> tests still satisfiable via bash; once tests are verified, code-review is blocked
	const largeDiffState = createDelegationState();
	largeDiffState.testsRequired = true;
	largeDiffState.reviewRequired = true;
	largeDiffState.dirtyReviewFiles.add("/repo/src/a.ts");
	largeDiffState.dirtyReviewLines = DEFAULT_DELEGATION_CONFIG.selfReviewMaxLines + 20;
	const g4 = evaluateCompletionGate(largeDiffState, bothDisabledSmallCfg);
	assert.deepEqual(g4.pending, ["tests", "code-review"]);
	assert.deepEqual(g4.satisfiablePending, ["tests"]);
	assert.deepEqual(g4.disabledRoles, ["reviewer"]);
	assert.equal(g4.blockedByDisabledRoles, false);
	largeDiffState.testsVerified = true;
	const g4AfterTests = evaluateCompletionGate(largeDiffState, bothDisabledSmallCfg);
	assert.deepEqual(g4AfterTests.pending, ["code-review"]);
	assert.deepEqual(g4AfterTests.satisfiablePending, []);
	assert.deepEqual(g4AfterTests.disabledRoles, ["reviewer"]);
	assert.equal(g4AfterTests.blockedByDisabledRoles, true);

	// 5. coder AND security-reviewer disabled, security-sensitive diff -> tests still satisfiable via bash; once tests are verified, code-review is blocked
	const bothSecDisabledCfg: DelegationConfig = {
		...DEFAULT_DELEGATION_CONFIG,
		mode: "enforce",
		roles: {
			...DEFAULT_DELEGATION_CONFIG.roles,
			coder: { ...DEFAULT_DELEGATION_CONFIG.roles.coder!, enabled: false },
			"security-reviewer": { ...DEFAULT_DELEGATION_CONFIG.roles["security-reviewer"]!, enabled: false },
		},
	};
	const g5 = evaluateCompletionGate(secDisabledTestsPending, bothSecDisabledCfg);
	assert.deepEqual(g5.pending, ["tests", "code-review"]);
	assert.deepEqual(g5.satisfiablePending, ["tests"]);
	assert.deepEqual(g5.disabledRoles, ["security-reviewer"]);
	assert.equal(g5.blockedByDisabledRoles, false);
	secDisabledTestsPending.testsVerified = true;
	const g5AfterTests = evaluateCompletionGate(secDisabledTestsPending, bothSecDisabledCfg);
	assert.deepEqual(g5AfterTests.pending, ["code-review"]);
	assert.deepEqual(g5AfterTests.satisfiablePending, []);
	assert.deepEqual(g5AfterTests.disabledRoles, ["security-reviewer"]);
	assert.equal(g5AfterTests.blockedByDisabledRoles, true);
});

test("PR #22 Ticket 02 (RB-3 / RB-9): evaluateSubagentResume ignores spoofed role, normalizes formatted run refs, and enforces chained rootId lineage", () => {
	const disabledOracleConfig: DelegationConfig = {
		...DEFAULT_DELEGATION_CONFIG,
		mode: "enforce",
		roles: {
			...DEFAULT_DELEGATION_CONFIG.roles,
			oracle: { ...DEFAULT_DELEGATION_CONFIG.roles.oracle!, enabled: false },
		},
	};

	const state = createDelegationState();
	recordRunStarted(state, {
		runId: "11111111-1111-4111-8111-111111111111",
		status: "running",
		role: "oracle",
		at: 100,
	});
	// Chained child runs started via resumeOf without explicit role
	recordRunStarted(state, {
		runId: "22222222-2222-4222-8222-222222222222",
		status: "running",
		resumeOf: "11111111-1111-4111-8111-111111111111",
		at: 200,
	});
	recordRunStarted(state, {
		runId: "33333333-3333-4333-8333-333333333333",
		status: "running",
		resumeOf: "22222222-2222-4222-8222-222222222222",
		at: 300,
	});

	// 1. Spoofed enabled `role` on input is ignored; authoritative oracle role is enforced
	const spoofedEval = evaluateSubagentResume(state, disabledOracleConfig, {
		id: "11111111-1111-4111-8111-111111111111",
		role: "coder",
		message: "continue",
	});
	assert.equal(spoofedEval.allowed, false);
	assert.equal(spoofedEval.kind, "disabled-role");
	assert.equal(spoofedEval.role, "oracle");

	// 2. Formatted run references accepted by subagent_wait / subagent_resume resolve to run ID
	const startProse =
		'Subagent 11111111-1111-4111-8111-111111111111 started (model github-copilot/gpt-5.4)\nCheck with subagent_wait({ id: "11111111-1111-4111-8111-111111111111" })';
	const queuedProse =
		"Subagent 22222222-2222-4222-8222-222222222222 queued behind active runs.";
	const waitCallRef = '  subagent_wait({ id: "33333333-3333-4333-8333-333333333333" })  ';

	assert.equal(
		resolveSteerRunId(state, "subagent_resume", { id: startProse }).rawRunId,
		"11111111-1111-4111-8111-111111111111",
	);
	assert.equal(
		evaluateSubagentResume(state, disabledOracleConfig, { id: startProse, role: "coder" }).allowed,
		false,
	);
	assert.equal(
		evaluateSubagentResume(state, disabledOracleConfig, { runId: queuedProse }).allowed,
		false,
	);
	assert.equal(
		evaluateSubagentResume(state, disabledOracleConfig, { run_id: waitCallRef }).allowed,
		false,
	);

	// 3. Chained child resume resolves rootId and blocks disabled root role
	const chainedEval = evaluateSubagentResume(state, disabledOracleConfig, {
		id: "33333333-3333-4333-8333-333333333333",
		message: "continue deeper",
	});
	assert.equal(chainedEval.allowed, false);
	assert.equal(chainedEval.role, "oracle");

	// 4. Snapshot rehydration restores role & resumeOf lineage (including terminal knownRuns, out-of-order)
	const rehydrated = createDelegationState();
	recordRunsSnapshot(rehydrated, {
		runs: [{ runId: "live-child", status: "running", resumeOf: "term-child" }],
		knownRuns: [
			{ runId: "live-child", resumeOf: "term-child" },
			{ runId: "term-child", resumeOf: "term-root" },
			{ runId: "term-root", role: "Oracle" },
		],
		at: 400,
	});
	assert.equal(rehydrated.runLineage.get("live-child"), "term-root");
	assert.equal(rehydrated.runLineage.get("term-child"), "term-root");
	assert.equal(rehydrated.runRoles.get("live-child"), "oracle");
	assert.equal(rehydrated.runRoles.get("term-child"), "oracle");
	assert.equal(
		evaluateSubagentResume(rehydrated, disabledOracleConfig, { id: "term-child", role: "coder" }).allowed,
		false,
	);
	assert.equal(
		evaluateSubagentResume(rehydrated, disabledOracleConfig, { id: "live-child" }).allowed,
		false,
	);
});

test("PR #22 Ticket 03 (RB-4): non-allowlisted custom tools are rejected in enforce and stripped in warn/off on oracle and read-only roles", () => {
	const enforceCfg = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
	for (const role of ["oracle", "explore", "research", "reviewer", "security-reviewer"] as const) {
		const enforceState = createDelegationState();
		resetTurnState(enforceState, classifyTurn("Implement feature", enforceCfg));

		const enforceRes = evaluateSubagentCall(enforceState, enforceCfg, {
			role,
			task: "inspect",
			tools: ["read", "custom_mutator"],
		});
		assert.equal(enforceRes.allowed, false, `enforce must reject custom_mutator on ${role}`);
		assert.equal(enforceRes.kind, "read-only-tools");
		assert.match(enforceRes.reason ?? "", /custom_mutator/);

		for (const mode of ["warn", "off"] as const) {
			const modeCfg = { ...DEFAULT_DELEGATION_CONFIG, mode };
			const state = createDelegationState();
			resetTurnState(state, classifyTurn("Implement feature", modeCfg));
			const res = evaluateSubagentCall(state, modeCfg, {
				role,
				task: "inspect",
				tools: ["read", "custom_mutator"],
			});
			assert.equal(res.allowed, true, `${mode} must allow after stripping on ${role}`);
			assert.deepEqual(res.patches[0]?.tools, ["read"]);
			if (mode === "warn") {
				assert.equal(res.kind, "read-only-tools");
				assert.match(res.reason ?? "", /custom_mutator/);
			} else {
				assert.deepEqual(res.warnings, []);
			}
		}
	}
});

test("PR #22 Ticket 03 (RB-4): mixed-case valid tools are normalized and non-string tools emit warning", () => {
	const cfg = DEFAULT_DELEGATION_CONFIG;
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature", cfg));

	const mixedCaseRes = evaluateSubagentCall(state, cfg, {
		role: "oracle",
		task: "advise",
		tools: ["Read", "BASH"],
	});
	assert.equal(mixedCaseRes.allowed, true);
	assert.deepEqual(mixedCaseRes.patches[0]?.tools, ["read", "bash"]);

	const nonStringRes = evaluateSubagentCall(state, cfg, {
		role: "oracle",
		task: "advise",
		tools: ["Read", 42, null] as unknown as string[],
	});
	assert.equal(nonStringRes.allowed, true);
	assert.deepEqual(nonStringRes.patches[0]?.tools, ["read"]);
	assert.ok(nonStringRes.warnings.some((w) => /non-string/i.test(w)));

	// In off mode, non-string warning is suppressed while tools are still normalized
	const offCfg = { ...cfg, mode: "off" as const };
	const offState = createDelegationState();
	resetTurnState(offState, classifyTurn("Implement feature", offCfg));
	const offNonStringRes = evaluateSubagentCall(offState, offCfg, {
		role: "oracle",
		task: "advise",
		tools: ["Read", 42] as unknown as string[],
	});
	assert.equal(offNonStringRes.allowed, true);
	assert.deepEqual(offNonStringRes.patches[0]?.tools, ["read"]);
	assert.deepEqual(offNonStringRes.warnings, []);
});

test("PR #22 Ticket 03 (RB-4): non-array entry.tools is handled across enforce, warn, and off", () => {
	for (const mode of ["enforce", "warn", "off"] as const) {
		const modeCfg = { ...DEFAULT_DELEGATION_CONFIG, mode };
		const state = createDelegationState();
		resetTurnState(state, classifyTurn("Implement feature", modeCfg));
		const res = evaluateSubagentCall(state, modeCfg, {
			role: "oracle",
			task: "advise",
			tools: "write" as unknown as string[],
		});
		if (mode === "enforce") {
			assert.equal(res.allowed, false);
			assert.equal(res.kind, "read-only-tools");
			assert.match(res.reason ?? "", /array/i);
		} else {
			assert.equal(res.allowed, true);
			assert.deepEqual(res.patches[0]?.tools, ["read", "grep", "find", "ls", "bash"]);
			if (mode === "warn") {
				assert.equal(res.kind, "read-only-tools");
				assert.match(res.reason ?? "", /array/i);
			} else {
				assert.deepEqual(res.warnings, []);
			}
		}
	}
});

test("PR #22 Ticket 03 (RB-5): elevated capabilities are blocked in enforce and warned/stripped in warn/off on oracle, explore, research, reviewer, and security-reviewer", () => {
	const enforceCfg = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
	const elevatedCaps = ["git:push", "gh:write", "env:deploy", "system:sudo"] as const;
	for (const role of ["oracle", "explore", "research", "reviewer", "security-reviewer"] as const) {
		for (const cap of elevatedCaps) {
			const enforceState = createDelegationState();
			resetTurnState(enforceState, classifyTurn("Implement feature", enforceCfg));
			const enforceRes = evaluateSubagentCall(enforceState, enforceCfg, {
				role,
				task: "check",
				capabilities: [cap],
			});
			assert.equal(enforceRes.allowed, false, `enforce must block ${cap} on ${role}`);
			assert.equal(enforceRes.kind, "read-only-capabilities");
			assert.match(enforceRes.reason ?? "", new RegExp(cap));

			for (const mode of ["warn", "off"] as const) {
				const modeCfg = { ...DEFAULT_DELEGATION_CONFIG, mode };
				const state = createDelegationState();
				resetTurnState(state, classifyTurn("Implement feature", modeCfg));
				const target: Record<string, unknown> = {
					role,
					task: "check",
					capabilities: [cap],
				};
				const res = evaluateSubagentCall(state, modeCfg, target);
				assert.equal(res.allowed, true, `${mode} must allow after stripping ${cap} on ${role}`);
				assert.deepEqual(res.patches[0]?.capabilities, []);
				applySubagentPatches(res.patches);
				assert.deepEqual(target.capabilities, []);
				if (mode === "warn") {
					assert.equal(res.kind, "read-only-capabilities");
					assert.match(res.reason ?? "", new RegExp(cap));
				} else {
					assert.deepEqual(res.warnings, []);
				}
			}
		}
	}
});

test("PR #22 Ticket 03 (RB-8): mode 'off' unknown-role returns no unknown-role kind or warning", () => {
	const offCfg = { ...DEFAULT_DELEGATION_CONFIG, mode: "off" as const };
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature", offCfg));
	const res = evaluateSubagentCall(state, offCfg, {
		role: "wizard",
		task: "do magic",
	});
	assert.equal(res.allowed, true);
	assert.equal(res.kind, undefined);
	assert.equal(res.reason, undefined);
	assert.deepEqual(res.warnings, []);
	assert.equal(res.patches.length, 0);
});

test("PR #22 Ticket 05 (RB-9a): global enabled: true overridden by project enabled: false, and invalid project enabled preserves global enabled: false", async () => {
	await withTempDir(async (dir) => {
		const agentDir = path.join(dir, "agent");
		const projectDir = path.join(dir, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(path.join(projectDir, ".pi"), { recursive: true });

		// 1) global enabled: true -> project enabled: false
		await writeFile(
			path.join(agentDir, "orchestrator-delegation.json"),
			JSON.stringify({
				roles: {
					oracle: { enabled: true },
				},
			}),
		);
		await writeFile(
			path.join(projectDir, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				delegation: {
					roles: {
						oracle: { enabled: false },
					},
				},
			}),
		);
		const trueToFalse = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.equal(trueToFalse.config.roles.oracle?.enabled, false);

		// 2) global enabled: false + invalid non-boolean project enabled -> preserves global false with warning
		await writeFile(
			path.join(agentDir, "orchestrator-delegation.json"),
			JSON.stringify({
				roles: {
					oracle: { enabled: false },
				},
			}),
		);
		await writeFile(
			path.join(projectDir, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				delegation: {
					roles: {
						oracle: { enabled: "true" },
					},
				},
			}),
		);
		const invalidPreservesGlobal = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.equal(invalidPreservesGlobal.config.roles.oracle?.enabled, false);
		assert.ok(invalidPreservesGlobal.warnings.some((w) => /enabled must be a boolean/.test(w)));
	});
});

test("partial oracle config inherits unless a provider or model is explicitly set", async () => {
	await withTempDir(async (dir) => {
		const agentDir = path.join(dir, "agent");
		const projectDir = path.join(dir, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(path.join(projectDir, ".pi"), { recursive: true });

		// 1) A thinking override alone leaves model inheritance intact.
		await writeFile(
			path.join(projectDir, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				delegation: {
					roles: {
						oracle: { thinking: "low" },
					},
				},
			}),
		);
		const nonModelCfg = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} }).config;
		assert.equal(nonModelCfg.roles.oracle?.configuredByUser, false);
		assert.equal(nonModelCfg.roles.oracle?.thinking, "low");
		const nonModelState = createDelegationState();
		resetTurnState(nonModelState, classifyTurn("Consult oracle", nonModelCfg));
		const inherited = evaluateSubagentCall(
			nonModelState,
			nonModelCfg,
			{ role: "oracle", task: "Stress-test plan" },
			{ canUseModel: () => false },
		);
		assert.equal(inherited.allowed, true);
		assert.deepEqual(inherited.fallbackWarnings, []);
		assert.equal(inherited.patches[0]?.provider, undefined);
		assert.equal(inherited.patches[0]?.model, undefined);

		// 2) Single-field model override flips configuredByUser: true and skips silent fallback
		await writeFile(
			path.join(projectDir, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				delegation: {
					roles: {
						oracle: { model: "custom-oracle-model" },
					},
				},
			}),
		);
		const modelOnlyCfg = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} }).config;
		assert.equal(modelOnlyCfg.roles.oracle?.configuredByUser, true);
		const modelOnlyState = createDelegationState();
		resetTurnState(modelOnlyState, classifyTurn("Consult oracle", modelOnlyCfg));
		const modelOnlyRes = evaluateSubagentCall(
			modelOnlyState,
			modelOnlyCfg,
			{ role: "oracle", task: "Stress-test plan" },
			{ canUseModel: () => false },
		);
		assert.equal(modelOnlyRes.allowed, true);
		assert.equal(modelOnlyRes.fallbackWarnings.length, 0);
		assert.equal(modelOnlyRes.patches[0]?.model, "custom-oracle-model");
		assert.equal(modelOnlyRes.patches[0]?.provider, undefined);

		// 3) Single-field provider override flips configuredByUser: true and skips silent fallback
		await writeFile(
			path.join(projectDir, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				delegation: {
					roles: {
						oracle: { provider: "custom-provider" },
					},
				},
			}),
		);
		const providerOnlyCfg = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} }).config;
		assert.equal(providerOnlyCfg.roles.oracle?.configuredByUser, true);
		const providerOnlyState = createDelegationState();
		resetTurnState(providerOnlyState, classifyTurn("Consult oracle", providerOnlyCfg));
		const providerOnlyRes = evaluateSubagentCall(
			providerOnlyState,
			providerOnlyCfg,
			{ role: "oracle", task: "Stress-test plan" },
			{ canUseModel: () => false },
		);
		assert.equal(providerOnlyRes.allowed, true);
		assert.equal(providerOnlyRes.fallbackWarnings.length, 0);
		assert.equal(providerOnlyRes.patches[0]?.provider, "custom-provider");
		assert.equal(providerOnlyRes.patches[0]?.model, undefined);
	});
});

test("PR #22 Ticket 05 (RB-9c): same-layer case-insensitive role key collision emits warning", async () => {
	await withTempDir(async (dir) => {
		const agentDir = path.join(dir, "agent");
		const projectDir = path.join(dir, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(path.join(projectDir, ".pi"), { recursive: true });

		await writeFile(
			path.join(projectDir, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				delegation: {
					roles: {
						oracle: { thinking: "low" },
						Oracle: { enabled: false },
					},
				},
			}),
		);

		const res = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
		assert.ok(
			res.warnings.some((w) => /collides case-insensitively with "oracle"/.test(w)),
			`expected case-insensitive collision warning, got: ${JSON.stringify(res.warnings)}`,
		);
		assert.equal(res.config.roles.oracle?.enabled, false);
		assert.equal(res.config.roles.oracle?.thinking, "low");
	});
});

test("PR #22 Ticket 05 (RB-9d & RB-10): disabled reviewer/security-reviewer prompt formatting and updated /delegation escape-hatch syntax", () => {
	const escapeHatchPattern =
		/\/delegation \[enforce\|warn\|off\|direct\|enable <role>\|disable <role>\|reset\|--json\]/;

	// Enabled coder section advertises full /delegation syntax
	const defaultSection = formatDelegationSection(enforceConfig());
	assert.match(defaultSection, escapeHatchPattern);

	// Disabled coder section also advertises full /delegation syntax
	const coderDisabledCfg: DelegationConfig = {
		...DEFAULT_DELEGATION_CONFIG,
		mode: "enforce",
		roles: {
			...DEFAULT_DELEGATION_CONFIG.roles,
			coder: { ...DEFAULT_DELEGATION_CONFIG.roles.coder!, enabled: false },
		},
	};
	assert.match(formatDelegationSection(coderDisabledCfg), escapeHatchPattern);

	// Disabled reviewer: formatDelegationSection + formatTurnDirective in review mode
	const reviewerDisabledCfg: DelegationConfig = {
		...DEFAULT_DELEGATION_CONFIG,
		mode: "enforce",
		roles: {
			...DEFAULT_DELEGATION_CONFIG.roles,
			reviewer: { ...DEFAULT_DELEGATION_CONFIG.roles.reviewer!, enabled: false },
		},
	};
	const reviewerSection = formatDelegationSection(reviewerDisabledCfg);
	assert.match(reviewerSection, /Disabled roles: reviewer/);
	assert.match(reviewerSection, /Disabled gate-critical roles in enforce mode \(reviewer\)/);
	assert.match(reviewerSection, /`reviewer` is currently disabled; for larger diffs re-enable with `\/delegation enable reviewer`/);

	const reviewState = createDelegationState();
	resetTurnState(reviewState, classifyTurn("Review the current diff", reviewerDisabledCfg));
	assert.equal(reviewState.turnMode, "review");
	const reviewDirective = formatTurnDirective(reviewState, reviewerDisabledCfg);
	assert.match(reviewDirective, /use `orchestrator_record_review` within self-review limits/);
	assert.match(reviewDirective, /role "reviewer" is disabled \(re-enable with \/delegation enable reviewer/);

	// Disabled security-reviewer: formatDelegationSection
	const secDisabledCfg: DelegationConfig = {
		...DEFAULT_DELEGATION_CONFIG,
		mode: "enforce",
		roles: {
			...DEFAULT_DELEGATION_CONFIG.roles,
			"security-reviewer": { ...DEFAULT_DELEGATION_CONFIG.roles["security-reviewer"]!, enabled: false },
		},
	};
	const secSection = formatDelegationSection(secDisabledCfg);
	assert.match(secSection, /Disabled roles: security-reviewer/);
	assert.match(secSection, /Disabled gate-critical roles in enforce mode \(security-reviewer\)/);
	assert.match(secSection, /high-risk diffs require `security-reviewer`, which is currently disabled/);
});

test("Single final review: evaluateReviewDuplication covers mixed roles, in-flight/pending, already-verified, security upgrade, 0-dirty-files, and exemptions", () => {
	const cfg = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
	const warnCfg = { ...DEFAULT_DELEGATION_CONFIG, mode: "warn" as const };
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature", cfg));

	// 0. 0 dirty review files -> blocks recon reviewer/security-reviewer
	const reconRes = evaluateReviewDuplication(state, cfg, { role: "reviewer", task: "Recon" });
	assert.equal(reconRes.allowed, false);
	assert.equal(reconRes.kind, "no-dirty-review-files");
	assert.match(reconRes.reason ?? "", /explore/i);

	// 1. Mixed reviewer + security-reviewer batch -> blocked in enforce, allowed with warning in warn
	const mixedInput = {
		tasks: [
			{ role: "reviewer", task: "Review" },
			{ role: "security-reviewer", task: "Security review" },
		],
	};
	const mixedEnforce = evaluateReviewDuplication(state, cfg, mixedInput);
	assert.equal(mixedEnforce.allowed, false);
	assert.equal(mixedEnforce.kind, "duplicate-review-batch");
	assert.match(mixedEnforce.reason ?? "", /security-reviewer.*alone/i);

	const mixedWarn = evaluateReviewDuplication(state, warnCfg, mixedInput);
	assert.equal(mixedWarn.allowed, true);
	assert.equal(mixedWarn.kind, "duplicate-review-batch");
	assert.match(mixedWarn.reason ?? "", /security-reviewer.*alone/i);

	// Duplicate same-role batch on dirty cwd -> blocked
	const dirtyState = createDelegationState();
	resetTurnState(dirtyState, classifyTurn("Implement feature", cfg));
	recordFileMutation(dirtyState, cfg, "src/a.ts", 10, 80, undefined, { source: "child" });
	const dupBatch = evaluateReviewDuplication(dirtyState, cfg, {
		tasks: [
			{ role: "reviewer", task: "Review A" },
			{ role: "reviewer", task: "Review B" },
		],
	});
	assert.equal(dupBatch.allowed, false);
	assert.equal(dupBatch.kind, "duplicate-review-batch");

	// 2. Pending dispatch blocks second review before runStarted
	state.pendingReviewDispatches.set("tc-1", "reviewer");
	const pendingRes = evaluateReviewDuplication(state, cfg, { role: "reviewer", task: "Second review" });
	assert.equal(pendingRes.allowed, false);
	assert.equal(pendingRes.kind, "review-in-flight");
	state.pendingReviewDispatches.clear();

	// 3. runStarted populates liveReviewRuns and clears matching pendingReviewDispatches; failed/cancelled clears liveReviewRuns
	recordFileMutation(state, cfg, "src/a.ts", 80, 90, undefined, { source: "child" });
	state.pendingReviewDispatches.set("tc-1", "reviewer");
	recordRunStarted(state, { runId: "rev-1", role: "reviewer" });
	assert.equal(state.pendingReviewDispatches.size, 0);
	assert.equal(state.liveReviewRuns.get("rev-1"), "reviewer");
	assert.equal(evaluateReviewDuplication(state, cfg, { role: "reviewer", task: "Dup" }).allowed, false);

	recordChildSettled(state, cfg, { runId: "rev-1", status: "failed", role: "reviewer", startedAt: 100, finishedAt: 110 });
	assert.equal(state.liveReviewRuns.size, 0);
	assert.equal(evaluateReviewDuplication(state, cfg, { role: "reviewer", task: "Relaunch after fail" }).allowed, true);

	recordRunStarted(state, { runId: "rev-2", role: "reviewer" });
	recordChildSettled(state, cfg, { runId: "rev-2", status: "cancelled", role: "reviewer", startedAt: 120, finishedAt: 130 });
	assert.equal(state.liveReviewRuns.size, 0);
	assert.equal(evaluateReviewDuplication(state, cfg, { role: "reviewer", task: "Relaunch after cancel" }).allowed, true);

	// 4. orchestrator_record_review pass blocks redundant reviewer; changes_requested + coder edit allows re-review
	recordFileMutation(state, cfg, "src/a.ts", 80, 140, undefined, { source: "child" });
	recordReviewInspection(state, 145);
	recordMainModelReview(state, { verdict: "pass", scope: "src/a.ts", summary: "ok" }, 150, {
		...cfg,
		selfReviewMaxFiles: 10,
		selfReviewMaxLines: 200,
	});
	const afterPass = evaluateReviewDuplication(state, cfg, { role: "reviewer", task: "Redundant" });
	assert.equal(afterPass.allowed, false);
	assert.equal(afterPass.kind, "review-already-verified");

	recordMainModelReview(state, { verdict: "changes_requested", scope: "src/a.ts", summary: "bug" }, 160, {
		...cfg,
		selfReviewMaxFiles: 10,
		selfReviewMaxLines: 200,
	});
	recordFileMutation(state, cfg, "src/a.ts", 10, 170);
	assert.equal(state.reviewVerified, false);
	assert.equal(evaluateReviewDuplication(state, cfg, { role: "reviewer", task: "Re-review after fix" }).allowed, true);

	// 5. Upgrade path: reviewer insufficient on security-sensitive diff -> security-reviewer allowed
	const secState = createDelegationState();
	resetTurnState(secState, classifyTurn("Implement auth", cfg));
	recordFileMutation(secState, cfg, "src/auth/login.ts", 60, 200);
	recordChildSettled(secState, cfg, {
		runId: "rev-plain",
		status: "completed",
		role: "reviewer",
		startedAt: 210,
		finishedAt: 220,
		report: { status: "ok", summary: "ok", unresolved: [] },
	});
	assert.equal(secState.reviewVerified, false);
	assert.equal(evaluateReviewDuplication(secState, cfg, { role: "security-reviewer", task: "Upgrade" }).allowed, true);

	// 6. Exemptions: turnMode review/security, directBypass, overrideConsumed, mode: off
	secState.reviewVerified = true;
	secState.liveReviewRuns.set("r-live", "reviewer");
	assert.equal(evaluateReviewDuplication(secState, { ...cfg, mode: "off" }, mixedInput).allowed, true);
	assert.equal(evaluateReviewDuplication(secState, cfg, mixedInput, { overrideConsumed: true }).allowed, true);
	secState.directBypass = true;
	assert.equal(evaluateReviewDuplication(secState, cfg, mixedInput).allowed, true);
	secState.directBypass = false;
	secState.turnMode = "review";
	assert.equal(evaluateReviewDuplication(secState, cfg, mixedInput).allowed, true);
	secState.turnMode = "security";
	assert.equal(evaluateReviewDuplication(secState, cfg, mixedInput).allowed, true);
});

test("Single final review: repo containment ignores /tmp scratch edits, keeps sibling linked worktrees, and handles symlinks in both directions", async () => {
	await withTempDir(async (dir) => {
		const cfg = enforceConfig();
		const mainRepo = path.join(dir, "main-repo");
		const siblingWt = path.join(dir, "main-repo-wt");
		const outsideDir = path.join(dir, "outside-scratch");
		await mkdir(path.join(mainRepo, ".git"), { recursive: true });
		await mkdir(path.join(mainRepo, "src"), { recursive: true });
		await mkdir(path.join(siblingWt, "src"), { recursive: true });
		await writeFile(path.join(siblingWt, ".git"), "gitdir: ../main-repo/.git/worktrees/wt1\n");
		await mkdir(outsideDir, { recursive: true });
		await writeFile(path.join(mainRepo, "src", "app.ts"), "export const a = 1;\n");
		await writeFile(path.join(outsideDir, "scratch.ts"), "export const s = 1;\n");

		await symlink(path.join(outsideDir, "scratch.ts"), path.join(mainRepo, "src", "link-to-outside.ts"));
		await symlink(path.join(mainRepo, "src", "app.ts"), path.join(outsideDir, "link-to-repo.ts"));

		const state = createDelegationState();
		resetTurnState(state, classifyTurn("Implement feature", cfg));

		recordFileMutation(state, cfg, path.join(outsideDir, "scratch.ts"), 80, 100, mainRepo);
		assert.equal(state.testsRequired, false);
		assert.equal(state.reviewRequired, false);

		recordFileMutation(state, cfg, path.join(mainRepo, "src", "link-to-outside.ts"), 80, 110, mainRepo);
		assert.equal(state.testsRequired, false);
		assert.equal(state.reviewRequired, false);

		recordFileMutation(state, cfg, path.join(outsideDir, "link-to-repo.ts"), 80, 120, mainRepo);
		assert.equal(state.testsRequired, true);
		assert.equal(state.reviewRequired, true);

		const wtState = createDelegationState();
		resetTurnState(wtState, classifyTurn("Implement in worktree", cfg));
		recordFileMutation(wtState, cfg, path.join(siblingWt, "src", "wt.ts"), 80, 130, mainRepo);
		assert.equal(wtState.testsRequired, true);
		assert.equal(wtState.reviewRequired, true);
	});
});

test("Review report blocking enforcement: blocked/partial/failed keeps gate armed, status ok clears even with unprefixed unresolved, omitted report fails closed", () => {
	const cfg = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature", cfg));

	recordFileMutation(state, cfg, "src/feature.ts", 80, 100);
	recordPassedCommand(state, cfg, "npm test", 110);
	assert.equal(state.reviewRequired, true);
	assert.equal(state.reviewVerified, false);

	// 1. status: "blocked" keeps gate armed
	recordChildSettled(state, cfg, {
		runId: "rev-blocked",
		status: "completed",
		role: "reviewer",
		startedAt: 120,
		finishedAt: 130,
		report: {
			status: "blocked",
			summary: "Critical bug found",
			unresolved: ["Null check missing in handler"],
		},
	});
	assert.equal(state.reviewVerified, false);
	assert.equal(state.reviewFindingsBlocking, true);
	assert.equal(state.hasCompletedReview, true);
	assert.match(state.lastReviewFindingsSummary ?? "", /Null check missing/);
	const blockedGate = evaluateCompletionGate(state, cfg);
	assert.deepEqual(blockedGate.pending, ["code-review"]);
	assert.match(blockedGate.reason, /fix the blocking review findings/i);
	assert.match(blockedGate.reason, /Null check missing in handler/);
	assert.match(blockedGate.reason, /delta re-review/i);

	// 2. status: "partial" keeps gate armed
	recordFileMutation(state, cfg, "src/feature.ts", 5, 140);
	recordPassedCommand(state, cfg, "npm test", 145);
	recordChildSettled(state, cfg, {
		runId: "rev-partial",
		status: "completed",
		role: "reviewer",
		startedAt: 150,
		finishedAt: 160,
		report: {
			status: "partial",
			summary: "Could not verify edge case",
		},
	});
	assert.equal(state.reviewVerified, false);
	assert.equal(state.reviewFindingsBlocking, true);

	// 3. status: "failed" keeps gate armed
	recordChildSettled(state, cfg, {
		runId: "rev-failed",
		status: "completed",
		role: "reviewer",
		startedAt: 170,
		finishedAt: 180,
		report: {
			status: "failed",
			summary: "Review failed due to missing test coverage",
			unresolved: ["Missing test for empty input"],
		},
	});
	assert.equal(state.reviewVerified, false);
	assert.equal(state.reviewFindingsBlocking, true);
	assert.match(state.lastReviewFindingsSummary ?? "", /Missing test for empty input/);

	// 4. Subsequent coder edit populates postReviewDirtyFiles and status: "ok" (even with unprefixed informational unresolved) clears it
	recordFileMutation(state, cfg, "src/feature.ts", 4, 190);
	recordPassedCommand(state, cfg, "npm test", 195);
	assert.equal(state.postReviewDirtyFiles.has("src/feature.ts"), true);
	recordChildSettled(state, cfg, {
		runId: "rev-clean",
		status: "completed",
		role: "reviewer",
		startedAt: 200,
		finishedAt: 210,
		report: {
			status: "ok",
			summary: "All findings resolved",
			unresolved: [".pi/ is untracked in git; follow up in a separate chore"],
			findings: [
				{ summary: "Null check missing in handler", disposition: "fixed", supportingEvidence: "handler guard verified" },
				{ summary: "Could not verify edge case", disposition: "disproved", supportingEvidence: "edge case covered by test" },
				{ summary: "Missing test for empty input", disposition: "fixed", supportingEvidence: "empty-input test added" },
			],
		},
	});
	assert.equal(state.reviewVerified, true);
	assert.equal(state.reviewFindingsBlocking, false);
	assert.equal(state.lastReviewFindingsSummary, undefined);
	assert.equal(state.postReviewDirtyFiles.size, 0);
	assert.deepEqual(evaluateCompletionGate(state, cfg).pending, []);

	// 5. Omitted report fails closed (marks reviewVerified: false, reviewFindingsBlocking: true)
	const compatState = createDelegationState();
	resetTurnState(compatState, classifyTurn("Implement compat", cfg));
	recordFileMutation(compatState, cfg, "src/compat.ts", 60, 100);
	recordPassedCommand(compatState, cfg, "npm test", 110);
	recordChildSettled(compatState, cfg, {
		runId: "rev-compat",
		status: "completed",
		role: "reviewer",
		startedAt: 120,
		finishedAt: 130,
	});
	assert.equal(compatState.reviewVerified, false);
	assert.equal(compatState.reviewFindingsBlocking, true);
	assert.match(compatState.lastReviewFindingsSummary ?? "", /without a parseable subagent-report/);
	assert.deepEqual(evaluateCompletionGate(compatState, cfg).pending, ["code-review"]);
});

test("Delta re-review prompt lists postReviewDirtyFiles when re-reviewing after fixes", () => {
	const cfg = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature", cfg));

	recordFileMutation(state, cfg, "src/a.ts", 60, 100);
	recordFileMutation(state, cfg, "src/b.ts", 60, 105);
	recordPassedCommand(state, cfg, "npm test", 110);
	// Complete an initial review, then edit only src/b.ts (simulating post-review fix)
	recordChildSettled(state, cfg, {
		runId: "rev-1",
		status: "completed",
		role: "reviewer",
		startedAt: 115,
		finishedAt: 120,
		report: { status: "ok", summary: "ok", unresolved: [] },
	});
	assert.equal(state.hasCompletedReview, true);

	recordFileMutation(state, cfg, "src/b.ts", 5, 130);
	recordPassedCommand(state, cfg, "npm test", 135);
	const gate = evaluateCompletionGate(state, cfg);
	assert.deepEqual(gate.pending, ["code-review"]);
	assert.match(gate.reason, /Verify prior review findings are resolved in the delta files: src\/b\.ts/);
});

test("Read-only bash allowlist allows date, git grep, and | sort|uniq|cut|tr while rejecting mutating flags", () => {
	// Allowed
	assert.equal(isReadOnlyBashAllowed("date"), true);
	assert.equal(isReadOnlyBashAllowed("date -u +%Y-%m-%dT%H:%M:%SZ"), true);
	assert.equal(isReadOnlyBashAllowed("git grep -n evaluateReviewDuplication .pi/"), true);
	assert.equal(isReadOnlyBashAllowed("git grep -n -i foo"), true);
	assert.equal(isReadOnlyBashAllowed("git grep --line-number foo -- src/"), true);
	assert.equal(isReadOnlyBashAllowed("git grep -- --ope"), true);
	assert.equal(isReadOnlyBashAllowed("git grep --line-number -- --ope"), true);
	assert.equal(isReadOnlyBashAllowed("git grep --name-only foo"), true);
	assert.equal(isReadOnlyBashAllowed("git grep --color=never -n foo"), true);
	assert.equal(isReadOnlyBashAllowed("git grep --max-count=5 -n foo"), true);
	assert.equal(isReadOnlyBashAllowed("git diff --name-only | sort -u | uniq -c | cut -d/ -f1 | tr '[:upper:]' '[:lower:]'"), true);
	assert.equal(isReadOnlyBashAllowed("ls -la | sort | head -n 10"), true);

	// Rejected mutating / pager flags
	assert.equal(isReadOnlyBashAllowed("date -s '2026-01-01'"), false);
	assert.equal(isReadOnlyBashAllowed("date --set='2026-01-01'"), false);
	assert.equal(isReadOnlyBashAllowed("date -us '2026-01-01'"), false);
	assert.equal(isReadOnlyBashAllowed("date --se 2020-01-01"), false);
	assert.equal(isReadOnlyBashAllowed("date 010100002020"), false);
	assert.equal(isReadOnlyBashAllowed("git grep -O vim foo"), false);
	assert.equal(isReadOnlyBashAllowed("git grep -nO foo"), false);
	assert.equal(isReadOnlyBashAllowed("git grep --op touch foo"), false);
	assert.equal(isReadOnlyBashAllowed("git grep --ope=touch foo"), false);
	assert.equal(isReadOnlyBashAllowed("git grep --op=vim foo"), false);
	assert.equal(isReadOnlyBashAllowed("git grep --open-files foo"), false);
	assert.equal(isReadOnlyBashAllowed("git grep --open=gzip foo"), false);
	assert.equal(isReadOnlyBashAllowed("git grep --open-files-in-pager foo"), false);
	assert.equal(isReadOnlyBashAllowed("git grep -e -- -O/tmp/pwn.sh"), false);
	assert.equal(isReadOnlyBashAllowed("git grep -ie -- -O/tmp/pwn.sh"), false);
	assert.equal(isReadOnlyBashAllowed("git grep -e -- --op=/tmp/pwn.sh"), false);
	assert.equal(isReadOnlyBashAllowed("git grep --reg -- -O/tmp/pwn.sh"), false);
	assert.equal(isReadOnlyBashAllowed("git grep --name-only -O/tmp/pwn.sh foo"), false);
	assert.equal(isReadOnlyBashAllowed("git grep --color -O/tmp/pwn.sh foo"), false);
	assert.equal(isReadOnlyBashAllowed("git grep --no-open-files-in-pager -O/tmp/pwn.sh foo"), false);
	assert.equal(isReadOnlyBashAllowed("git grep --line -O/tmp/pwn.sh foo"), false);
	assert.equal(isReadOnlyBashAllowed("git grep --recursive -O/tmp/pwn.sh foo"), false);
	assert.equal(isReadOnlyBashAllowed("git grep --textconv -O/tmp/pwn.sh foo"), false);
	assert.equal(isReadOnlyBashAllowed("git grep --name-only --open-files-in-pager=/tmp/pwn.sh foo"), false);
	assert.equal(isReadOnlyBashAllowed("git grep --regexp -- -O/tmp/pwn.sh"), false);
	assert.equal(isReadOnlyBashAllowed("ls -la | sort -o /tmp/out.txt"), false);
	assert.equal(isReadOnlyBashAllowed("ls -la | sort --output=/tmp/out.txt"), false);
	assert.equal(isReadOnlyBashAllowed("ls -la | sort -uo /tmp/out.txt"), false);
	assert.equal(isReadOnlyBashAllowed("git log | sort --out=/tmp/x"), false);
	assert.equal(isReadOnlyBashAllowed("git log | sort --compress-program=sh"), false);
	assert.equal(isReadOnlyBashAllowed("git log | sort -T /tmp"), false);
	assert.equal(isReadOnlyBashAllowed("git log | sort /etc/passwd"), false);
	assert.equal(isReadOnlyBashAllowed("git log | uniq - /tmp/x"), false);
	assert.equal(isReadOnlyBashAllowed("git log | uniq /tmp/in /tmp/out"), false);

	// Additional safe allowlist checks
	assert.equal(isReadOnlyBashAllowed("date -I"), true);
	assert.equal(isReadOnlyBashAllowed("date --iso-8601=seconds"), true);
	assert.equal(isReadOnlyBashAllowed("date -R"), true);
	assert.equal(isReadOnlyBashAllowed("date --rfc-3339=seconds"), true);
	assert.equal(isReadOnlyBashAllowed("date -d '2026-01-01' +%s"), true);
	assert.equal(isReadOnlyBashAllowed("git log --oneline | sort -k 2,2 -t : -rn | uniq -ci"), true);
});

test("parseReadOnlyPipeline rejects unquoted expansions/globs and double-quoted $ while allowing quoted literals", () => {
	// Rejected unquoted brace, ANSI-C, parameter, variable, and glob expansions
	assert.equal(isReadOnlyBashAllowed("git grep {-O/tmp/pwn.sh,foo}"), false);
	assert.equal(isReadOnlyBashAllowed("git grep $'\\x2dO/tmp/pwn.sh' foo"), false);
	assert.equal(isReadOnlyBashAllowed("git grep ${X:--O/tmp/pwn.sh} foo"), false);
	assert.equal(isReadOnlyBashAllowed('git grep "${X:--O/tmp/pwn.sh}" foo'), false);
	assert.equal(isReadOnlyBashAllowed("git grep $VAR foo"), false);
	assert.equal(isReadOnlyBashAllowed('git grep "$VAR" foo'), false);
	assert.equal(isReadOnlyBashAllowed("git grep * foo"), false);
	assert.equal(isReadOnlyBashAllowed("git grep ? foo"), false);
	assert.equal(isReadOnlyBashAllowed("git grep [a] foo"), false);
	assert.equal(isReadOnlyBashAllowed("ls ~"), false);
	assert.equal(isReadOnlyBashAllowed("ls ~/foo"), false);

	// Allowed single-quoted literals, double-quoted non-expanding regex, and non-leading tilde
	assert.equal(isReadOnlyBashAllowed("git grep 'foo{1,2}'"), true);
	assert.equal(isReadOnlyBashAllowed("git grep '$foo'"), true);
	assert.equal(isReadOnlyBashAllowed("git grep 'foo*bar'"), true);
	assert.equal(isReadOnlyBashAllowed('git grep "foo.*bar"'), true);
	assert.equal(isReadOnlyBashAllowed("git show HEAD~1"), true);
});

test("parseReadOnlyPipeline rejects non-ASCII/control whitespace in unquoted tokens", () => {
	assert.equal(isReadOnlyBashAllowed("git grep -e hello -ex\v-e -O/tmp/pwn.sh"), false);
	assert.equal(isReadOnlyBashAllowed("git grep -e hello -ex\f-e -O/tmp/pwn.sh"), false);
	assert.equal(isReadOnlyBashAllowed("git grep -e hello -ex\u00a0-e -O/tmp/pwn.sh"), false);
	assert.equal(isReadOnlyBashAllowed("git grep -e hello -ex\u2028-e -O/tmp/pwn.sh"), false);
	assert.equal(isReadOnlyBashAllowed("git grep -e hello -ex\0-e -O/tmp/pwn.sh"), false);
	assert.equal(isReadOnlyBashAllowed("git grep -e hello -ex\x1b-e -O/tmp/pwn.sh"), false);
	assert.equal(isReadOnlyBashAllowed("git grep -e hello -ex\x7f-e -O/tmp/pwn.sh"), false);
});

test("R9: blocked review of a pre-existing diff records a ledger blocker even without session dirty tracking", () => {
	const cfg = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Review PR #42", cfg));
	assert.equal(state.dirtyReviewFiles.size, 0);

	recordChildSettled(state, cfg, {
		runId: "pure-rev",
		status: "completed",
		role: "reviewer",
		startedAt: 100,
		finishedAt: 110,
		report: {
			status: "blocked",
			summary: "PR has a bug",
			unresolved: ["PR bug X"],
		},
	});

	assert.equal(state.reviewFindingsBlocking, true);
	assert.match(state.lastReviewFindingsSummary ?? "", /PR bug X/);
	assert.deepEqual(evaluateCompletionGate(state, cfg).pending, ["code-review"]);
});

test("reviewFindingsBlocking with postReviewDirtyFiles.size > 0 emits delta re-review prompt naming postReviewDirtyFiles and prior findings", () => {
	const cfg = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature", cfg));

	recordFileMutation(state, cfg, "src/handler.ts", 60, 100);
	recordPassedCommand(state, cfg, "npm test", 110);

	recordChildSettled(state, cfg, {
		runId: "rev-blocking",
		status: "completed",
		role: "reviewer",
		startedAt: 120,
		finishedAt: 130,
		report: {
			status: "blocked",
			summary: "Missing validation",
			unresolved: ["Validate empty payload"],
		},
	});
	assert.equal(state.reviewFindingsBlocking, true);
	assert.equal(state.postReviewDirtyFiles.size, 0);

	// Before coder edits, gate prompts to fix blocking review findings via coder
	const beforeFixGate = evaluateCompletionGate(state, cfg);
	assert.match(beforeFixGate.reason, /fix the blocking review findings/i);
	assert.match(beforeFixGate.reason, /Validate empty payload/);

	// After coder fixes src/handler.ts, postReviewDirtyFiles is populated and gate emits targeted delta re-review prompt
	recordFileMutation(state, cfg, "src/handler.ts", 5, 140);
	recordPassedCommand(state, cfg, "npm test", 145);
	assert.equal(state.postReviewDirtyFiles.size, 1);
	const afterFixGate = evaluateCompletionGate(state, cfg);
	assert.deepEqual(afterFixGate.pending, ["code-review"]);
	assert.match(afterFixGate.reason, /subagent\(\{ role: "reviewer"/);
	assert.match(afterFixGate.reason, /Verify prior blocking review findings \([^)]*Validate empty payload\) are resolved in the delta files: src\/handler\.ts/);
});

function serializedSubagentTask(reason: string, role: "reviewer" | "security-reviewer"): string {
	const marker = `subagent({ role: "${role}", task: `;
	const start = reason.indexOf(marker);
	assert.ok(start >= 0, `expected ${role} subagent suggestion in gate reason: ${reason}`);
	const rest = reason.slice(start + marker.length);
	assert.equal(rest[0], '"', "task must be a JSON string literal");
	let end = 1;
	let escaped = false;
	for (; end < rest.length; end += 1) {
		const char = rest[end];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (char === "\\") {
			escaped = true;
			continue;
		}
		if (char === '"') break;
	}
	assert.ok(end < rest.length, "task literal must terminate");
	const task = JSON.parse(rest.slice(0, end + 1));
	assert.equal(typeof task, "string");
	assert.ok(rest.slice(end + 1).startsWith(" })"), "subagent suggestion must close as valid syntax");
	return task;
}

test("completion gate serializes hostile findings and filenames in reviewer task suggestions", () => {
	const cfg = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
	const hostileFinding = 'Check "quoted" value with backslash \\ and newline\nsecond line';
	const hostileFile = 'src/we"ird\\name.ts';
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature", cfg));

	recordFileMutation(state, cfg, hostileFile, 60, 100);
	recordPassedCommand(state, cfg, "npm test", 110);
	recordChildSettled(state, cfg, {
		runId: "rev-hostile",
		status: "completed",
		role: "reviewer",
		startedAt: 120,
		finishedAt: 130,
		report: {
			status: "blocked",
			summary: "hostile finding",
			unresolved: [hostileFinding],
		},
	});
	recordFileMutation(state, cfg, hostileFile, 5, 140);
	recordPassedCommand(state, cfg, "npm test", 145);

	const gate = evaluateCompletionGate(state, cfg);
	assert.deepEqual(gate.pending, ["code-review"]);
	const task = serializedSubagentTask(gate.reason, "reviewer");
	assert.match(task, /Verify prior blocking review findings/);
	assert.ok(task.includes(hostileFinding), "reviewer task must preserve the hostile finding text");
	assert.ok(task.includes(hostileFile), "reviewer task must preserve the hostile filename");
});

test("completion gate serializes hostile findings and filenames in security-reviewer task suggestions", () => {
	const cfg = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
	const hostileFinding = 'Audit "token" path with backslash \\ and newline\nsecond line';
	const hostileFile = 'src/auth/we"ird\\name.ts';
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Audit security auth change", cfg));

	recordFileMutation(state, cfg, hostileFile, 10, 100);
	recordPassedCommand(state, cfg, "npm test", 110);
	recordChildSettled(state, cfg, {
		runId: "sec-hostile",
		status: "completed",
		role: "security-reviewer",
		startedAt: 120,
		finishedAt: 130,
		report: {
			status: "blocked",
			summary: "hostile finding",
			unresolved: [hostileFinding],
		},
	});
	recordFileMutation(state, cfg, hostileFile, 5, 140);
	recordPassedCommand(state, cfg, "npm test", 145);

	const gate = evaluateCompletionGate(state, cfg);
	assert.deepEqual(gate.pending, ["code-review"]);
	assert.equal(state.securitySensitiveDirty, true);
	const task = serializedSubagentTask(gate.reason, "security-reviewer");
	assert.match(task, /Verify prior blocking review findings/);
	assert.ok(task.includes(hostileFinding), "security-reviewer task must preserve the hostile finding text");
	assert.ok(task.includes(hostileFile), "security-reviewer task must preserve the hostile filename");
});

test("V5 retro: DEFAULT_ROLES['security-reviewer'].thinking defaults to 'medium'", () => {
	assert.equal(DEFAULT_ROLES["security-reviewer"]?.thinking, "medium");
});

test("V5 retro: isDocOnlyFile and evaluateParentWrite allow parent write on doc-only files in enforce mode while blocking non-doc write", () => {
	assert.equal(isDocOnlyFile("docs/specs/2026-12-11-example.md"), true);
	assert.equal(isDocOnlyFile("docs/tickets/01.md"), true);
	assert.equal(isDocOnlyFile("README.md"), true);
	assert.equal(isDocOnlyFile("notes.txt"), true);
	assert.equal(isDocOnlyFile("src/app.ts"), false);
	assert.equal(isDocOnlyFile("package.json"), false);
	assert.equal(isDocOnlyFile(""), false);

	const hardConfig = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const, softFirstOffense: false };
	const state = createDelegationState();

	const docWrite = evaluateParentWrite(state, hardConfig, "write", {
		path: "docs/specs/2026-12-11-example.md",
		content: "# Spec\n\nLong doc...\n",
	});
	assert.equal(docWrite.allowed, true);
	assert.equal(docWrite.warning, undefined);
	assert.equal(state.editedFilesThisTurn.size, 0);
	assert.equal(state.editedLinesThisTurn, 0);

	const codeWrite = evaluateParentWrite(state, hardConfig, "write", {
		path: "src/app.ts",
		content: R1_BIG_NEW,
	});
	assert.equal(codeWrite.allowed, false);
	assert.match(codeWrite.reason ?? "", /cap: 60/i);
});

test("V5 retro: formatDelegationSection documents doc-only parent write and per-domain standalone test verification", () => {
	const section = formatDelegationSection(enforceConfig());
	assert.match(section, /doc-only `edit`\/`write`s/i);
	assert.match(section, /small direct `edit`\/`write`s/i);
	assert.match(section, /multi-file or over-budget `edit`\/`write`s/i);
	const playbook = readFileSync(new URL("../../../../skills/delegation-playbook/SKILL.md", import.meta.url), "utf8");
	assert.match(playbook, /When editing shared modules\/factories, run each touched domain's isolated test folder individually/);
});

test("PR26 T02: recordMainModelReview cannot clear reviewFindingsBlocking set by an independent reviewer", () => {
	const cfg = {
		...DEFAULT_DELEGATION_CONFIG,
		mode: "enforce" as const,
		selfReviewMaxFiles: 5,
		selfReviewMaxLines: 100,
	};
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature", cfg));

	recordFileMutation(state, cfg, "src/handler.ts", 10, 100);
	recordPassedCommand(state, cfg, "npm test", 110);

	recordChildSettled(state, cfg, {
		runId: "rev-block-1",
		status: "completed",
		role: "reviewer",
		startedAt: 120,
		finishedAt: 130,
		report: {
			status: "blocked",
			summary: "Null dereference on empty input",
			unresolved: ["Guard empty input in handler"],
		},
	});
	assert.equal(state.reviewFindingsBlocking, true);

	// Even with fresh inspection evidence, self-review must be rejected for both pass and accepted_with_notes
	recordReviewInspection(state, 135);
	const passRes = recordMainModelReview(
		state,
		{ verdict: "pass", scope: "src/handler.ts", summary: "Looks fine to me" },
		140,
		cfg,
	);
	assert.equal(passRes.ok, false);
	assert.match(passRes.error ?? "", /coder/i);
	assert.match(passRes.error ?? "", /reviewer|security-reviewer/i);
	assert.equal(state.reviewFindingsBlocking, true);
	assert.deepEqual(evaluateCompletionGate(state, cfg).pending, ["code-review"]);

	const notesRes = recordMainModelReview(
		state,
		{ verdict: "accepted_with_notes", scope: "src/handler.ts", summary: "Minor note" },
		145,
		cfg,
	);
	assert.equal(notesRes.ok, false);
	assert.equal(state.reviewFindingsBlocking, true);
	assert.deepEqual(evaluateCompletionGate(state, cfg).pending, ["code-review"]);

	// Independent reviewer settling with status: "ok" clears reviewFindingsBlocking
	recordChildSettled(state, cfg, {
		runId: "rev-ok-2",
		status: "completed",
		role: "reviewer",
		startedAt: 150,
		finishedAt: 160,
		report: {
			status: "ok",
			summary: "All blocking findings resolved",
			unresolved: [],
			findings: [
				{ summary: "Guard empty input in handler", disposition: "fixed", supportingEvidence: "empty input guard added; tests pass" },
			],
		},
	});
	assert.equal(state.reviewFindingsBlocking, false);
	assert.deepEqual(evaluateCompletionGate(state, cfg).pending, []);
});

test("PR26 T03: isDocOnlyFile, evaluateParentWrite, and recordFileMutation resolve symlinks before doc-only exemption", async () => {
	const tmp = await mkdtemp(path.join(tmpdir(), "pi-doc-symlink-"));
	try {
		await writeFile(path.join(tmp, "real.ts"), "export const x = 1;\n");
		await writeFile(path.join(tmp, "real.md"), "# Real Doc\n");
		await symlink("real.ts", path.join(tmp, "link.md"));
		await symlink("missing.ts", path.join(tmp, "dangling.md"));

		const hardConfig = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const, softFirstOffense: false };
		const state = createDelegationState();

		// Existing and dangling .md symlinks to .ts targets must NOT be treated as doc-only
		assert.equal(isDocOnlyFile("link.md", hardConfig, tmp), false);
		assert.equal(isDocOnlyFile("dangling.md", hardConfig, tmp), false);
		assert.equal(isDocOnlyFile("real.md", hardConfig, tmp), true);
		assert.equal(isDocOnlyFile("new-doc.md", hardConfig, tmp), true);

		const linkWrite = evaluateParentWrite(
			state,
			hardConfig,
			"write",
			{ path: "link.md", content: R1_BIG_NEW },
			tmp,
		);
		assert.equal(linkWrite.allowed, false);

		const danglingWrite = evaluateParentWrite(
			state,
			hardConfig,
			"write",
			{ path: "dangling.md", content: R1_BIG_NEW },
			tmp,
		);
		assert.equal(danglingWrite.allowed, false);

		const newDocWrite = evaluateParentWrite(
			state,
			hardConfig,
			"write",
			{ path: "new-doc.md", content: "# New Doc\n" },
			tmp,
		);
		assert.equal(newDocWrite.allowed, true);

		// recordFileMutation must NOT exempt link.md or dangling.md
		const mutState1 = createDelegationState();
		recordFileMutation(mutState1, hardConfig, "link.md", 10, 100, tmp);
		assert.equal(mutState1.dirtyReviewFiles.size, 1);
		assert.equal(mutState1.testsRequired, true);

		const mutState2 = createDelegationState();
		recordFileMutation(mutState2, hardConfig, "dangling.md", 10, 100, tmp);
		assert.equal(mutState2.dirtyReviewFiles.size, 1);
		assert.equal(mutState2.testsRequired, true);

		// Real doc file remains exempted in recordFileMutation
		const mutStateDoc = createDelegationState();
		recordFileMutation(mutStateDoc, hardConfig, "real.md", 10, 100, tmp);
		assert.equal(mutStateDoc.dirtyReviewFiles.size, 0);
		assert.equal(mutStateDoc.testsRequired, false);
	} finally {
		await rm(tmp, { recursive: true, force: true });
	}
});

test("PR26 review fix 1: date -I optional-arg consumes rest of token and blocks trailing mutating flags", () => {
	assert.equal(isReadOnlyBashAllowed("date -Id --file=/dev/null"), false);
	assert.equal(isReadOnlyBashAllowed("date -Id --set=2001-01-01"), false);
	assert.equal(isReadOnlyBashAllowed("date -uId --set=2001-01-01"), false);

	assert.equal(isReadOnlyBashAllowed("date -I"), true);
	assert.equal(isReadOnlyBashAllowed("date -Id"), true);
	assert.equal(isReadOnlyBashAllowed("date -Iseconds"), true);
	assert.equal(isReadOnlyBashAllowed("date -uI"), true);
});

test("PR26 review fix 2: reviewer and security-reviewer fail closed when settling without a parseable subagent-report", () => {
	const cfg = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };

	for (const role of ["reviewer", "security-reviewer"] as const) {
		const state = createDelegationState();
		resetTurnState(state, classifyTurn("Implement feature", cfg));
		recordFileMutation(state, cfg, "src/feature.ts", 60, 100);
		recordPassedCommand(state, cfg, "npm test", 110);

		recordChildSettled(state, cfg, {
			runId: `rev-missing-${role}`,
			status: "completed",
			role,
			startedAt: 120,
			finishedAt: 130,
			report: undefined,
		});

		assert.equal(state.reviewVerified, false, `${role} without report must not verify review`);
		assert.equal(state.reviewFindingsBlocking, true, `${role} without report must set reviewFindingsBlocking`);
		assert.match(
			state.lastReviewFindingsSummary ?? "",
			/without a parseable subagent-report/,
			`${role} without report must record missing/unparseable report summary`,
		);
		assert.equal(state.hasCompletedReview, true);
		assert.equal(state.postReviewDirtyFiles.size, 0);
		assert.deepEqual(evaluateCompletionGate(state, cfg).pending, ["code-review"]);
	}
});

test("PR26 review fix 3: evaluateCompletionGate never suggests orchestrator_record_review while reviewFindingsBlocking is true", () => {
	const enabledCfg = {
		...DEFAULT_DELEGATION_CONFIG,
		mode: "enforce" as const,
		selfReviewMaxFiles: 5,
		selfReviewMaxLines: 100,
	};
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature", enabledCfg));
	recordFileMutation(state, enabledCfg, "src/handler.ts", 10, 100);
	recordPassedCommand(state, enabledCfg, "npm test", 110);
	recordChildSettled(state, enabledCfg, {
		runId: "rev-block",
		status: "completed",
		role: "reviewer",
		startedAt: 120,
		finishedAt: 130,
		report: {
			status: "blocked",
			summary: "Missing validation",
			unresolved: ["Validate input"],
		},
	});
	// Subsequent fix edit populates postReviewDirtyFiles
	recordFileMutation(state, enabledCfg, "src/handler.ts", 4, 140);
	recordPassedCommand(state, enabledCfg, "npm test", 145);
	assert.equal(state.reviewFindingsBlocking, true);
	assert.ok(state.postReviewDirtyFiles.size > 0);

	// 1. reviewer enabled -> suggests independent delta re-review, NOT orchestrator_record_review
	const enabledGate = evaluateCompletionGate(state, enabledCfg);
	assert.deepEqual(enabledGate.pending, ["code-review"]);
	assert.equal(enabledGate.blockedByDisabledRoles, false);
	assert.equal(enabledGate.reason.includes(RECORD_REVIEW_TOOL), false);
	assert.match(enabledGate.reason, /subagent\(\{ role: "reviewer"/);

	// 2. reviewer disabled (small diff within self-review limits) -> blockedByDisabledRoles, no orchestrator_record_review
	const disabledCfg: DelegationConfig = {
		...enabledCfg,
		roles: {
			...enabledCfg.roles,
			reviewer: {
				...enabledCfg.roles.reviewer!,
				enabled: false,
			},
		},
	};
	const disabledGate = evaluateCompletionGate(state, disabledCfg);
	assert.deepEqual(disabledGate.pending, ["code-review"]);
	assert.ok(disabledGate.disabledRoles.includes("reviewer"));
	assert.equal(disabledGate.blockedByDisabledRoles, true);
	assert.equal(disabledGate.reason.includes(RECORD_REVIEW_TOOL), false);
	assert.match(disabledGate.reason, /self-review cannot clear blocking review findings/i);
});

test("Ticket 03: autonomous-frontier coerces to enforce with deprecation warning in file config and env var, and shipped examples parse cleanly", async () => {
	await withTempDir(
		async (root) => {
			const agentDir = path.join(root, "agent");
			const projectDir = path.join(root, "project");
			await mkdir(agentDir, { recursive: true });
			await mkdir(path.join(projectDir, ".pi"), { recursive: true });

			const defaultRead = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
			assert.equal(defaultRead.config.mode, "warn", "default mode is warn");
			assert.deepEqual(defaultRead.warnings, []);

			// Env var coercion (case-insensitive, trimmed)
			const envRead = readDelegationConfig(projectDir, {
				trusted: true,
				agentDir,
				env: { [DELEGATION_ENV]: "  Autonomous-Frontier  " },
			});
			assert.equal(envRead.config.mode, "enforce");
			assert.deepEqual(envRead.warnings, [DEPRECATED_AUTONOMOUS_FRONTIER_WARNING]);

			// Global config file coercion
			await writeFile(
				path.join(agentDir, DELEGATION_CONFIG_BASENAME),
				JSON.stringify({ mode: "autonomous-frontier" }),
			);
			const globalFileRead = readDelegationConfig(projectDir, { trusted: false, agentDir, env: {} });
			assert.equal(globalFileRead.config.mode, "enforce");
			assert.deepEqual(globalFileRead.warnings, [DEPRECATED_AUTONOMOUS_FRONTIER_WARNING]);

			// Trusted project config file coercion
			await writeFile(
				path.join(agentDir, DELEGATION_CONFIG_BASENAME),
				JSON.stringify({ mode: "warn" }),
			);
			await writeFile(
				path.join(projectDir, ".pi", "orchestrator.json"),
				JSON.stringify({ version: 1, delegation: { mode: "  autonomous-frontier " } }),
			);
			const projectFileRead = readDelegationConfig(projectDir, { trusted: true, agentDir, env: {} });
			assert.equal(projectFileRead.config.mode, "enforce");
			assert.deepEqual(projectFileRead.warnings, [DEPRECATED_AUTONOMOUS_FRONTIER_WARNING]);

			// Shipped example configs default to "warn" and produce zero warnings
			const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..", "..", "..");
			const exampleDelegationPath = path.join(repoRoot, "docs", "harness", "examples", "orchestrator-delegation.example.json");
			const exampleOrchPath = path.join(repoRoot, ".pi", "extensions", "orchestrator", "orchestrator.example.json");

			const exampleRead1 = readDelegationConfig(projectDir, {
				trusted: false,
				agentDir,
				env: { [DELEGATION_CONFIG_ENV]: exampleDelegationPath },
			});
			assert.equal(exampleRead1.config.mode, "warn");
			assert.deepEqual(exampleRead1.warnings, []);

			const exampleOrchProject = path.join(root, "example-orch-project");
			await mkdir(path.join(exampleOrchProject, ".pi"), { recursive: true });
			await writeFile(path.join(exampleOrchProject, ".pi", "orchestrator.json"), readFileSync(exampleOrchPath, "utf8"));
			const exampleRead2 = readDelegationConfig(exampleOrchProject, {
				trusted: true,
				agentDir: path.join(root, "empty-agent"),
				env: {},
			});
			assert.equal(exampleRead2.config.mode, "warn");
			assert.deepEqual(exampleRead2.warnings, []);
		},
		{ delegationEnv: undefined },
	);
});

test("enforce mode enforces disabled-role checks in evaluateSubagentCall and evaluateSubagentResume", () => {
	const disabledReviewerCfg: DelegationConfig = {
		...DEFAULT_DELEGATION_CONFIG,
		mode: "enforce",
		roles: {
			...DEFAULT_DELEGATION_CONFIG.roles,
			reviewer: { ...DEFAULT_DELEGATION_CONFIG.roles.reviewer!, enabled: false },
		},
	};
	const state = createDelegationState();

	const callEval = evaluateSubagentCall(state, disabledReviewerCfg, { role: "reviewer", task: "Review diff" });
	assert.equal(callEval.allowed, false);
	assert.equal(callEval.kind, "disabled-role");
	assert.match(callEval.reason ?? "", /disabled/i);

	const enabledEval = evaluateSubagentCall(state, disabledReviewerCfg, { role: "explore", task: "Find files" });
	assert.equal(enabledEval.allowed, true);

	recordRunStarted(state, { runId: "run-rev-1", role: "reviewer" });
	const resumeEval = evaluateSubagentResume(state, disabledReviewerCfg, { id: "run-rev-1", task: "Continue" });
	assert.equal(resumeEval.allowed, false);
	assert.equal(resumeEval.kind, "disabled-role");
	assert.equal(resumeEval.role, "reviewer");
});

test("Experiment 4: verifiedCommandsSinceLastEdit tracks passing verification commands, deduplicates/caps at 8, and clears on review-relevant edit", () => {
	const state = createDelegationState();
	assert.deepEqual(state.verifiedCommandsSinceLastEdit, []);

	recordFileMutation(state, DEFAULT_DELEGATION_CONFIG, "src/a.ts", 10, 100);
	assert.deepEqual(state.verifiedCommandsSinceLastEdit, []);

	// Stale command before edit is ignored
	assert.equal(recordPassedCommand(state, DEFAULT_DELEGATION_CONFIG, "node --test a.test.ts", 50), false);
	assert.deepEqual(state.verifiedCommandsSinceLastEdit, []);

	// Passing verification commands after edit are recorded and deduplicated
	assert.equal(recordPassedCommand(state, DEFAULT_DELEGATION_CONFIG, "node --test a.test.ts", 110), true);
	assert.equal(recordPassedCommand(state, DEFAULT_DELEGATION_CONFIG, "  node --test a.test.ts  ", 111), true);
	assert.equal(recordPassedCommand(state, DEFAULT_DELEGATION_CONFIG, "pytest tests/test_a.py", 112), true);
	assert.deepEqual(state.verifiedCommandsSinceLastEdit, [
		"node --test a.test.ts",
		"pytest tests/test_a.py",
	]);

	// Cap at 8 unique commands
	for (let i = 0; i < 10; i++) {
		recordPassedCommand(state, DEFAULT_DELEGATION_CONFIG, `node --test suite-${i}.test.ts`, 120 + i);
	}
	assert.equal(state.verifiedCommandsSinceLastEdit.length, 8);

	// Subsequent review-relevant edit clears verifiedCommandsSinceLastEdit
	recordFileMutation(state, DEFAULT_DELEGATION_CONFIG, "src/b.ts", 5, 200);
	assert.deepEqual(state.verifiedCommandsSinceLastEdit, []);

	// Settled coder with edits + passing commands repopulates it
	recordChildSettled(state, DEFAULT_DELEGATION_CONFIG, {
		runId: "coder-1",
		role: "coder",
		status: "completed",
		startedAt: 205,
		finishedAt: 220,
		activitySummary: {
			editedFiles: [{ path: "src/b.ts", changedLines: 8, lastEditAt: 210 }],
			passedCommands: [{ command: "node --test b.test.ts", at: 215 }],
		},
	});
	assert.deepEqual(state.verifiedCommandsSinceLastEdit, ["node --test b.test.ts"]);
});

test("Experiment 4: formatReviewEvidenceBundle returns '' when empty and formats compact files, commands, and diff --stat without raw diff", () => {
	assert.equal(formatReviewEvidenceBundle({}), "");
	assert.equal(
		formatReviewEvidenceBundle({
			changedFiles: [],
			changedLines: 0,
			verifiedCommands: [],
			diffStat: "   ",
		}),
		"",
	);

	const formatted = formatReviewEvidenceBundle({
		changedFiles: ["src/a.ts", "src/b.ts"],
		changedLines: 42,
		verifiedCommands: ["node --test a.test.ts"],
		diffStat: " src/a.ts | 30 +++\n src/b.ts | 12 ++-",
	});

	assert.ok(formatted.startsWith(REVIEW_EVIDENCE_HEADER));
	assert.match(formatted, /### Session-edited files \(2, ~42 changed lines\)/);
	assert.doesNotMatch(formatted, /### Tracked changed files/);
	assert.match(formatted, /src\/a\.ts/);
	assert.match(formatted, /src\/b\.ts/);
	assert.match(formatted, /~42 changed lines/);
	assert.match(formatted, /node --test a\.test\.ts/);
	assert.match(formatted, /do not re-run already-passing full suites unnecessarily/i);
	assert.match(formatted, /### git diff --stat/);
	assert.match(formatted, /src\/a\.ts \| 30 \+\+\+/);
	assert.match(formatted, /Inspect specific hunks on demand/i);
	assert.doesNotMatch(formatted, /```diff/);
});

test("Experiment 2: isVerifyCommand recognizes quality-gate.mjs and formatReviewEvidenceBundle includes qualityReceipts", () => {
	const { config: cfg } = readDelegationConfig(undefined);
	assert.equal(isVerifyCommand("node tools/quality-gate.mjs --stage lint", cfg), true);
	assert.equal(isVerifyCommand("node tools/quality-gate.mjs --check ruff-lint", cfg), true);
	assert.equal(isVerifyCommand("node /abs/path/tools/quality-gate.mjs --stage final_gate", cfg), true);
	assert.equal(isVerifyCommand("./tools/quality-gate.mjs --check syntax", cfg), true);
	assert.equal(isVerifyCommand("node tools/quality-gate.mjs --stage lint || true", cfg), false);
	assert.equal(isVerifyCommand("echo node tools/quality-gate.mjs --stage lint", cfg), false);
	assert.equal(isVerifyCommand("node tools/quality-gate.mjs --status", cfg), false);
	assert.equal(isVerifyCommand("node tools/quality-gate.mjs --list", cfg), false);
	assert.equal(isVerifyCommand("node tools/quality-gate.mjs --help", cfg), false);
	assert.equal(isVerifyCommand("node tools/quality-gate.mjs -h", cfg), false);

	assert.equal(
		formatReviewEvidenceBundle({
			qualityReceipts: { shortHash: "abc123def456", passedChecks: [], passedStages: [] },
		}),
		"",
	);

	const withReceipts = formatReviewEvidenceBundle({
		qualityReceipts: {
			shortHash: "abc123def456",
			passedChecks: ["syntax", "rule-table"],
			passedStages: ["lint"],
		},
	});
	assert.ok(withReceipts.startsWith(REVIEW_EVIDENCE_HEADER));
	assert.match(
		withReceipts,
		/- quality receipts \(tree abc123def456\): stages=\[lint\] checks=\[syntax, rule-table\] \(already passed on this tree; do not re-run\)/,
	);
});

test("detectAnyCommitOrPrCommand catches chained, piped, wrapped, env-prefixed, subshell, and absolute-path commit/push/PR commands", () => {
	assert.equal(detectAnyCommitOrPrCommand("true && git commit -m x"), "commit");
	assert.equal(detectAnyCommitOrPrCommand("git commit -m x; true"), "commit");
	assert.equal(detectAnyCommitOrPrCommand("git push origin HEAD | cat"), "push");
	assert.equal(detectAnyCommitOrPrCommand("sh -c 'git commit -m x'"), "commit");
	assert.equal(detectAnyCommitOrPrCommand("bash -lc 'git push origin main'"), "push");
	assert.equal(detectAnyCommitOrPrCommand("/usr/bin/git commit -m x"), "commit");
	assert.equal(detectAnyCommitOrPrCommand("env git commit -m x"), "commit");
	assert.equal(detectAnyCommitOrPrCommand("command git commit -m x"), "commit");
	assert.equal(detectAnyCommitOrPrCommand("GIT_AUTHOR_NAME=a git commit -m x"), "commit");
	assert.equal(detectAnyCommitOrPrCommand("eval git push origin HEAD"), "push");
	assert.equal(detectAnyCommitOrPrCommand("gh pr merge 1; true"), "pr-merge");
	assert.equal(detectAnyCommitOrPrCommand("true || /usr/local/bin/gh pr create --fill"), "pr-create");
	assert.equal(detectAnyCommitOrPrCommand("echo $(git commit -m x)"), "commit");
	assert.equal(detectAnyCommitOrPrCommand("echo `git push`"), "push");
	assert.equal(detectAnyCommitOrPrCommand("git -c user.name=a commit -m x"), "commit");
	assert.equal(detectAnyCommitOrPrCommand("git --git-dir=.git --no-pager push origin HEAD"), "push");
	assert.equal(detectAnyCommitOrPrCommand("{ git commit -m x; }"), "commit");
	assert.equal(detectAnyCommitOrPrCommand("if true; then git push; fi"), "push");
	assert.equal(detectAnyCommitOrPrCommand("timeout 60 git push origin HEAD"), "push");
	assert.equal(detectAnyCommitOrPrCommand("sudo -u root git push origin HEAD"), "push");
	assert.equal(detectAnyCommitOrPrCommand("env -S 'git push origin HEAD'"), "push");
	assert.equal(detectAnyCommitOrPrCommand("rtk git commit -m x"), "commit");
	assert.equal(detectAnyCommitOrPrCommand("rtk git push"), "push");
	assert.equal(classifyCommitOrPrCommand("rtk git commit -m x"), null);
	assert.equal(classifyCommitOrPrCommand("rtk git push"), null);
	// Plain classifier still returns null for chained trailing commands so dirty state is not blindly cleared
	assert.equal(classifyCommitOrPrCommand("git commit -m x && echo dirty > a.ts"), null);
	// Non-commit commands mentioning git commit in arguments must not false-positive
	assert.equal(detectAnyCommitOrPrCommand("grep 'git commit' src/a.ts"), null);
	assert.equal(detectAnyCommitOrPrCommand("git status --short"), null);
	assert.equal(detectAnyCommitOrPrCommand("git diff HEAD"), null);
});

test("isChainedCommitWithNonReadOnlySegment flags chained commit+mutating commands while allowing plain/read-only commits", () => {
	assert.equal(
		isChainedCommitWithNonReadOnlySegment("echo 'export const x = 1;' >> src/app.ts && git add src/app.ts && git commit -m 'bypass'"),
		true,
	);
	assert.equal(
		isChainedCommitWithNonReadOnlySegment("sed -i 's/a/b/' src/a.ts && git commit -am 'bypass'"),
		true,
	);
	assert.equal(
		isChainedCommitWithNonReadOnlySegment("git commit -m 'ok' && echo dirty > src/a.ts"),
		true,
	);
	assert.equal(
		isChainedCommitWithNonReadOnlySegment("sh -c 'echo x > a.ts && git add a.ts && git commit -m x'"),
		true,
	);
	assert.equal(
		isChainedCommitWithNonReadOnlySegment("npm test && git commit -m 'x'"),
		true,
	);
	assert.equal(
		isChainedCommitWithNonReadOnlySegment("echo $(git commit -m x)"),
		true,
	);

	// Normal commits and read-only preflight + commit remain allowed
	assert.equal(isChainedCommitWithNonReadOnlySegment("git commit -m 'ok'"), false);
	assert.equal(isChainedCommitWithNonReadOnlySegment("git add src/a.ts && git commit -m 'ok'"), false);
	assert.equal(isChainedCommitWithNonReadOnlySegment("git status && git commit -m 'ok'"), false);
	assert.equal(isChainedCommitWithNonReadOnlySegment("git diff --stat | head -n 5 && git add -A && git commit -m 'ok'"), false);
	assert.equal(isChainedCommitWithNonReadOnlySegment("env git commit -m 'ok'"), false);
	assert.equal(isChainedCommitWithNonReadOnlySegment("git status"), false);
});

test("shipped example orchestrator configs load cleanly without pinning subagent models", async () => {
	const repoRoot = path.resolve(import.meta.dirname, "../../../..");
	const exampleFiles = [
		{
			filePath: path.join(repoRoot, ".pi/extensions/orchestrator/orchestrator.example.json"),
			extractDelegation: (raw: Record<string, unknown>) => raw.delegation,
		},
		{
			filePath: path.join(repoRoot, "docs/harness/examples/orchestrator-delegation.example.json"),
			extractDelegation: (raw: Record<string, unknown>) => raw,
		},
	];

	const tmpDir = await mkdtemp(path.join(tmpdir(), "orch-example-oracle-"));
	const prevGlobalCfg = process.env.PI_ORCHESTRATOR_DELEGATION_CONFIG;
	try {
		for (let i = 0; i < exampleFiles.length; i += 1) {
			const { filePath, extractDelegation } = exampleFiles[i]!;
			const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
			const delegationJson = extractDelegation(parsed);
			const cfgPath = path.join(tmpDir, `delegation-${i}.json`);
			await writeFile(cfgPath, JSON.stringify(delegationJson), "utf8");
			process.env.PI_ORCHESTRATOR_DELEGATION_CONFIG = cfgPath;

			const loaded = readDelegationConfig(tmpDir);
			assert.deepEqual(loaded.warnings, [], `expected no warnings loading ${filePath}`);
			assertDefaultRoleRouting(loaded.config.roles, filePath);

			const host = await startOrchestrator(tmpDir, {
				modelRegistry: { getProviderAuthStatus: () => ({ configured: true }) },
			});
			await runPrompt(host, "Design a high-risk migration");
			const oracleInput: Record<string, unknown> = {
				role: "oracle",
				task: "Check architecture tradeoffs",
			};
			assert.equal(await host.fire("tool_call", { toolName: "subagent", input: oracleInput }), undefined);
			assert.equal("provider" in oracleInput, false);
			assert.equal("model" in oracleInput, false);
			assert.equal(host.notifications.some((n) => /falling back/i.test(n.message)), false);
		}
	} finally {
		if (prevGlobalCfg === undefined) {
			delete process.env.PI_ORCHESTRATOR_DELEGATION_CONFIG;
		} else {
			process.env.PI_ORCHESTRATOR_DELEGATION_CONFIG = prevGlobalCfg;
		}
		await rm(tmpDir, { recursive: true, force: true });
	}
});

test("Ticket 03: explainWorkerReadOnlyBashBlock unsupported pipe sink guidance lists exact ALLOWED_PIPE_SINKS", () => {
	const msgExplore = explainWorkerReadOnlyBashBlock("ls | jq .", "explore");
	const msgOracle = explainWorkerReadOnlyBashBlock("ls | jq .", "oracle");
	for (const msg of [msgExplore, msgOracle]) {
		assert.match(msg, /unsupported pipe sink/i);
		assert.match(msg, /\| head, \| tail, \| wc, \| cat, \| sort, \| uniq, \| cut, \| tr/);
	}
});

test("Ticket 04: reviewer settled in a different worktree/repo does not clear or block parent dirty files", async () => {
	const cfg = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const };
	const tmpRoot = await mkdtemp(path.join(tmpdir(), "t04-wt-scope-"));
	const parentRepo = path.join(tmpRoot, "parent-repo");
	const otherRepo = path.join(tmpRoot, "other-repo");
	try {
		await mkdir(path.join(parentRepo, ".git"), { recursive: true });
		await mkdir(path.join(parentRepo, "src"), { recursive: true });
		await mkdir(path.join(otherRepo, ".git"), { recursive: true });
		await mkdir(path.join(otherRepo, "src"), { recursive: true });

		const state = createDelegationState();
		resetTurnState(state, classifyTurn("Implement feature", cfg));
		recordFileMutation(state, cfg, "src/feature.ts", 80, 100, parentRepo);
		recordPassedCommand(state, cfg, "node --test", 110, null, parentRepo);
		assert.equal(state.reviewRequired, true);
		assert.equal(state.reviewVerified, false);

		// 1. Clean reviewer in otherRepo must NOT verify parentRepo's dirty files
		recordChildSettled(
			state,
			cfg,
			{
				runId: "rev-other-ok",
				status: "completed",
				role: "reviewer",
				cwd: otherRepo,
				startedAt: 120,
				finishedAt: 130,
				report: { status: "ok", summary: "other repo clean", unresolved: [] },
			},
			null,
			parentRepo,
		);
		assert.equal(state.reviewVerified, false, "reviewer in otherRepo must not verify parentRepo");
		assert.equal(state.hasCompletedReview, false);

		// 2. Blocked reviewer in otherRepo must NOT block parentRepo's review gate
		recordChildSettled(
			state,
			cfg,
			{
				runId: "rev-other-blocked",
				status: "completed",
				role: "reviewer",
				cwd: otherRepo,
				startedAt: 135,
				finishedAt: 140,
				report: { status: "blocked", summary: "other repo bug", unresolved: ["other bug"] },
			},
			null,
			parentRepo,
		);
		assert.equal(state.reviewFindingsBlocking, false, "reviewer in otherRepo must not block parentRepo");
		assert.equal(state.lastReviewFindingsSummary, undefined);

		// 3. Reviewer in parentRepo (including subdirectory) DOES verify parentRepo's dirty files
		recordChildSettled(
			state,
			cfg,
			{
				runId: "rev-parent-ok",
				status: "completed",
				role: "reviewer",
				cwd: path.join(parentRepo, "src"),
				startedAt: 145,
				finishedAt: 150,
				report: { status: "ok", summary: "parent repo clean", unresolved: [] },
			},
			null,
			parentRepo,
		);
		assert.equal(state.reviewVerified, true);
		assert.equal(state.reviewFindingsBlocking, false);
	} finally {
		await rm(tmpRoot, { recursive: true, force: true });
	}
});

test("Ticket 04: non-blocking reviewer notes pass without wedging, degraded report has recovery path, genuine findings still block", () => {
	const cfg = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" as const, selfReviewMaxFiles: 5, selfReviewMaxLines: 100 };

	// 1. status: "ok" with only non-blocking nit/note/minor items verifies without blocking
	const nitState = createDelegationState();
	resetTurnState(nitState, classifyTurn("Implement feature", cfg));
	recordFileMutation(nitState, cfg, "src/feature.ts", 60, 100);
	recordPassedCommand(nitState, cfg, "node --test", 110);
	recordChildSettled(nitState, cfg, {
		runId: "rev-nits",
		status: "completed",
		role: "reviewer",
		startedAt: 120,
		finishedAt: 130,
		report: {
			status: "ok",
			summary: "Approved with minor nits",
			unresolved: [
				"nit: consider renaming helper",
				"[non-blocking] add a docstring later",
				"Note: pre-existing formatting in test",
			],
		},
	});
	assert.equal(nitState.reviewVerified, true);
	assert.equal(nitState.reviewFindingsBlocking, false);
	assert.deepEqual(evaluateCompletionGate(nitState, cfg).pending, []);

	// 2. status: "ok" with unprefixed informational unresolved also clears the gate (status is sole blocking signal)
	const unprefixedOkState = createDelegationState();
	resetTurnState(unprefixedOkState, classifyTurn("Implement feature", cfg));
	recordFileMutation(unprefixedOkState, cfg, "src/feature.ts", 60, 100);
	recordPassedCommand(unprefixedOkState, cfg, "node --test", 110);
	recordChildSettled(unprefixedOkState, cfg, {
		runId: "rev-unprefixed-ok",
		status: "completed",
		role: "reviewer",
		startedAt: 120,
		finishedAt: 130,
		report: {
			status: "ok",
			summary: "Approved; .pi/ is untracked in git",
			unresolved: [".pi/ is untracked in git and not part of tracked diff"],
		},
	});
	assert.equal(unprefixedOkState.reviewVerified, true);
	assert.equal(unprefixedOkState.reviewFindingsBlocking, false);
	assert.equal(unprefixedOkState.lastReviewFindingsSummary, undefined);
	assert.deepEqual(evaluateCompletionGate(unprefixedOkState, cfg).pending, []);

	// 2b. status: "blocked" or "failed" still blocks
	const blockedState = createDelegationState();
	resetTurnState(blockedState, classifyTurn("Implement feature", cfg));
	recordFileMutation(blockedState, cfg, "src/feature.ts", 60, 100);
	recordPassedCommand(blockedState, cfg, "node --test", 110);
	recordChildSettled(blockedState, cfg, {
		runId: "rev-blocked-finding",
		status: "completed",
		role: "reviewer",
		startedAt: 120,
		finishedAt: 130,
		report: {
			status: "blocked",
			summary: "Found one real issue",
			unresolved: ["Missing null check on user input"],
		},
	});
	assert.equal(blockedState.reviewVerified, false);
	assert.equal(blockedState.reviewFindingsBlocking, true);
	assert.deepEqual(evaluateCompletionGate(blockedState, cfg).pending, ["code-review"]);

	// 3. Degraded/unparsed report (report: undefined) fails closed on reviewVerified, but does not tell user to "fix code"
	//    and allows recovery via re-running reviewer OR orchestrator_record_review within self-review limits
	const degradedState = createDelegationState();
	resetTurnState(degradedState, classifyTurn("Implement feature", cfg));
	recordFileMutation(degradedState, cfg, "src/feature.ts", 10, 100);
	recordPassedCommand(degradedState, cfg, "node --test", 110);
	recordChildSettled(degradedState, cfg, {
		runId: "rev-degraded",
		status: "completed",
		role: "reviewer",
		startedAt: 120,
		finishedAt: 130,
		report: undefined,
	});
	assert.equal(degradedState.reviewVerified, false);
	const degradedGate = evaluateCompletionGate(degradedState, cfg);
	assert.deepEqual(degradedGate.pending, ["code-review"]);
	assert.equal(
		/fix the blocking review findings/i.test(degradedGate.reason),
		false,
		"degraded report without findings should not instruct model to fix code findings",
	);
	recordReviewInspection(degradedState, 135);
	const selfReview = recordMainModelReview(
		degradedState,
		{ verdict: "pass", scope: "src/feature.ts", summary: "Verified after degraded reviewer output" },
		140,
		cfg,
	);
	assert.equal(selfReview.ok, true, "orchestrator_record_review should recover from degraded unparsed report within limits");
	assert.deepEqual(evaluateCompletionGate(degradedState, cfg).pending, []);
});

test("Ticket 04: recordRunsSnapshot preserves newly started in-flight review runs not yet in snapshot", () => {
	const state = createDelegationState();
	recordRunStarted(state, { runId: "rev-new", status: "running", role: "reviewer", at: 100 });
	assert.equal(state.liveReviewRuns.get("rev-new"), "reviewer");

	// Stale/empty snapshot arrives before rev-new is persisted in snapshot
	recordRunsSnapshot(state, { runs: [], at: 105 });
	assert.equal(state.liveReviewRuns.get("rev-new"), "reviewer");

	// Snapshot with knownRuns showing rev-new is terminal DOES remove it
	recordRunsSnapshot(state, {
		runs: [],
		knownRuns: [{ runId: "rev-new", role: "reviewer" }],
		at: 110,
	});
	assert.equal(state.liveReviewRuns.has("rev-new"), false);
});

test("Ticket 05: isVerifyCommand rejects lookalike quality-gate.mjs outside tools/ and external --config paths", () => {
	const cfg = DEFAULT_DELEGATION_CONFIG;
	assert.equal(isVerifyCommand("node /tmp/quality-gate.mjs --stage lint", cfg), false);
	assert.equal(isVerifyCommand("node ./scripts/quality-gate.mjs --stage lint", cfg), false);
	assert.equal(isVerifyCommand("node ./fake-tools/quality-gate.mjs --stage lint", cfg), false);
	assert.equal(isVerifyCommand("node quality-gate.mjs --stage lint", cfg), false);
	assert.equal(isVerifyCommand("node tools/quality-gate.mjs --config /tmp/evil.yaml --stage lint", cfg), false);
	assert.equal(isVerifyCommand("node tools/quality-gate.mjs --config=/tmp/evil.yaml --stage lint", cfg), false);
	assert.equal(isVerifyCommand("node tools/quality-gate.mjs --config ../outside.yaml --stage lint", cfg), false);
	assert.equal(isVerifyCommand("node tools/quality-gate.mjs --config packages/a/../../outside.yaml --stage lint", cfg), false);
	assert.equal(isVerifyCommand("node tools/quality-gate.mjs --config .agent/quality.yaml --stage lint", cfg), true);
	assert.equal(isVerifyCommand("node tools/quality-gate.mjs --config=packages/app/.agent/quality.yaml --stage lint", cfg), true);
});

test("Ticket 03 (cross-repo cd): extractLeadingCdTarget parses quoted/unquoted paths safely and resolves relative targets", () => {
	assert.deepEqual(extractLeadingCdTarget("cd /repo/b && node --test", "/repo/a"), {
		targetDir: "/repo/b",
		rest: "node --test",
	});
	assert.deepEqual(extractLeadingCdTarget("cd '/path with spaces/repo b' && npm test", "/repo/a"), {
		targetDir: "/path with spaces/repo b",
		rest: "npm test",
	});
	assert.deepEqual(extractLeadingCdTarget('cd "/path with spaces/repo b" && pytest', "/repo/a"), {
		targetDir: "/path with spaces/repo b",
		rest: "pytest",
	});
	assert.deepEqual(extractLeadingCdTarget("cd ../repo-b && node --test", "/work/repo-a"), {
		targetDir: "/work/repo-b",
		rest: "node --test",
	});
	// Rejects shell injection, command substitution, flags, non-&& separators, and missing rest
	assert.equal(extractLeadingCdTarget('cd "$(pwd)" && node --test', "/repo/a"), null);
	assert.equal(extractLeadingCdTarget("cd `pwd` && node --test", "/repo/a"), null);
	assert.equal(extractLeadingCdTarget('cd "$HOME/repo" && node --test', "/repo/a"), null);
	assert.equal(extractLeadingCdTarget("cd - && node --test", "/repo/a"), null);
	assert.equal(extractLeadingCdTarget("cd -L /repo/b && node --test", "/repo/a"), null);
	assert.equal(extractLeadingCdTarget("cd /repo/b; node --test", "/repo/a"), null);
	assert.equal(extractLeadingCdTarget("cd /repo/b &&", "/repo/a"), null);
	assert.equal(extractLeadingCdTarget('cd "" && node --test', "/repo/a"), null);
	assert.equal(extractLeadingCdTarget("node --test", "/repo/a"), null);
	// Rejects chained cd after && so it cannot clear the wrong worktree
	assert.equal(extractLeadingCdTarget("cd /a && cd /b && npm test", "/repo/a"), null);
	assert.equal(extractLeadingCdTarget("cd /a && cd", "/repo/a"), null);
});

test("Ticket 03 (cross-repo cd): recordPassedCommand clears dirtyTestCwds for repo B when session cwd is repo A", async () => {
	await withTempDir(async (root) => {
		const repoA = path.join(root, "repo-a");
		const repoB = path.join(root, "repo b");
		const repoC = path.join(root, "repo-c");
		await mkdir(path.join(repoA, ".git"), { recursive: true });
		await mkdir(path.join(repoB, ".git"), { recursive: true });
		await mkdir(path.join(repoC, ".git"), { recursive: true });

		const cfg = DEFAULT_DELEGATION_CONFIG;

		// 1. Unquoted absolute path
		const state1 = createDelegationState("implement", cfg);
		recordFileMutation(state1, cfg, path.join(repoC, "src/app.ts"), 5, 100, repoC);
		assert.equal(state1.testsVerified, false);
		assert.equal(recordPassedCommand(state1, cfg, `cd ${repoC} && node --test`, 110, null, repoA), true);
		assert.equal(state1.testsVerified, true);
		assert.equal(state1.dirtyTestCwds.size, 0);

		// 2. Quoted path with spaces
		const state2 = createDelegationState("implement", cfg);
		recordFileMutation(state2, cfg, path.join(repoB, "src/app.ts"), 5, 100, repoB);
		assert.equal(state2.testsVerified, false);
		assert.equal(recordPassedCommand(state2, cfg, `cd "${repoB}" && node --test`, 110, null, repoA), true);
		assert.equal(state2.testsVerified, true);
		assert.equal(state2.dirtyTestCwds.size, 0);

		// 3. Single-quoted relative path from repoA
		const state3 = createDelegationState("implement", cfg);
		recordFileMutation(state3, cfg, path.join(repoB, "src/app.ts"), 5, 100, repoB);
		assert.equal(recordPassedCommand(state3, cfg, "cd '../repo b' && node --test", 110, null, repoA), true);
		assert.equal(state3.testsVerified, true);
		assert.equal(state3.dirtyTestCwds.size, 0);
	});
});

test("Ticket 03 (cross-repo cd): classifyCommitOrPrCommand and isChainedCommitWithNonReadOnlySegment allow leading cd <dir> while blocking mutating chains", () => {
	assert.equal(classifyCommitOrPrCommand('cd /repo && git add -A && git commit -m "msg"'), "commit");
	assert.equal(classifyCommitOrPrCommand("cd '/path with spaces/repo' && git commit -m 'msg'"), "commit");
	assert.equal(classifyCommitOrPrCommand('cd "/path with spaces/repo" && git add src/a.ts && git push'), "push");
	assert.equal(classifyCommitOrPrCommand("cd /repo && gh pr create --fill"), "pr-create");
	assert.equal(classifyCommitOrPrCommand("cd /repo && gh pr merge 123 --squash"), "pr-merge");

	// Reject cd flags, empty cd target, multiple cd, non-leading cd, or command substitution
	assert.equal(classifyCommitOrPrCommand('cd - && git commit -m "msg"'), null);
	assert.equal(classifyCommitOrPrCommand('cd -L /repo && git commit -m "msg"'), null);
	assert.equal(classifyCommitOrPrCommand('cd "" && git commit -m "msg"'), null);
	assert.equal(classifyCommitOrPrCommand('cd /a && cd /b && git commit -m "msg"'), null);
	assert.equal(classifyCommitOrPrCommand('git add -A && cd /repo && git commit -m "msg"'), null);
	assert.equal(classifyCommitOrPrCommand('cd "$(pwd)" && git commit -m "msg"'), null);

	// Allowed by isChainedCommitWithNonReadOnlySegment
	assert.equal(isChainedCommitWithNonReadOnlySegment('cd /repo && git add -A && git commit -m "msg"'), false);
	assert.equal(isChainedCommitWithNonReadOnlySegment('cd "/path with spaces/repo" && git status && git add -A && git commit -m "msg"'), false);

	// Mutating segments chained before git commit remain blocked
	assert.equal(isChainedCommitWithNonReadOnlySegment('cd /repo && echo x > a && git commit -m "msg"'), true);
	assert.equal(isChainedCommitWithNonReadOnlySegment('cd /repo && node mutate.js && git commit -m "msg"'), true);
	assert.equal(isChainedCommitWithNonReadOnlySegment('cd "$(evil)" && git commit -m "msg"'), true);
	assert.equal(isChainedCommitWithNonReadOnlySegment('cd - && git commit -m "msg"'), true);
	// cd segments containing redirections/metacharacters must be rejected
	assert.equal(isChainedCommitWithNonReadOnlySegment("cd x>foo.ts && git commit -m 'msg'"), true);
	assert.equal(isChainedCommitWithNonReadOnlySegment("git commit -m 'msg' && cd x>foo.ts"), true);
	assert.equal(isChainedCommitWithNonReadOnlySegment("cd x<foo.ts && git commit -m 'msg'"), true);
	assert.equal(isChainedCommitWithNonReadOnlySegment("cd `pwd` && git commit -m 'msg'"), true);
});

test("Ticket 02 (loosen-enforce): DEFAULT_DELEGATION_CONFIG matches loosened caps and benchmarked discovery budgets", () => {
	assert.equal(DEFAULT_DELEGATION_CONFIG.maxEditedFilesPerTurn, 3);
	assert.equal(DEFAULT_DELEGATION_CONFIG.maxEditLines, 60);
	assert.equal(DEFAULT_DELEGATION_CONFIG.reviewThresholdFiles, 3);
	assert.equal(DEFAULT_DELEGATION_CONFIG.reviewThresholdLines, 80);
	assert.deepEqual(DEFAULT_DELEGATION_CONFIG.discoveryBudgets, {
		qa: 12,
		debug: 8,
		review: 8,
		implement: 6,
		"quick-fix": 6,
		security: 4,
	});
});

test("Ticket 02 (loosen-enforce): overwrite via write enforces read-before-write and counts net diff lines; brand-new file does not require read; doc-only exempts both edit and write", async () => {
	await withTempDir(async (dir) => {
		const hardCfg = enforceConfig({ softFirstOffense: false });
		const srcDir = path.join(dir, "src");
		await mkdir(srcDir, { recursive: true });
		const existingPath = path.join(srcDir, "existing.ts");
		const baseLines = Array.from({ length: 100 }, (_, i) => `export const line${i} = ${i};`);
		await writeFile(existingPath, baseLines.join("\n") + "\n", "utf8");

		// Overwriting existing non-doc file without reading is rejected (edit-unread)
		const state = createDelegationState();
		const updatedLines = [...baseLines, "export const line100 = 100;", "export const line101 = 101;"];
		const unreadOverwrite = evaluateParentWrite(
			state,
			hardCfg,
			"write",
			{ path: "src/existing.ts", content: updatedLines.join("\n") + "\n" },
			dir,
		);
		assert.equal(unreadOverwrite.allowed, false);
		assert.match(unreadOverwrite.reason ?? "", /overwrite unread file/i);

		// After reading, overwriting 100-line file with +2 lines counts 2 net changed lines (within 60-line cap)
		state.viewedFiles.add(existingPath);
		const readOverwrite = evaluateParentWrite(
			state,
			hardCfg,
			"write",
			{ path: "src/existing.ts", content: updatedLines.join("\n") + "\n" },
			dir,
		);
		assert.equal(readOverwrite.allowed, true);
		assert.equal(readOverwrite.changedLines, 2);
		assert.equal(state.editedLinesThisTurn, 2);

		// Brand-new non-doc file does not require read-before-write
		const newContent = Array.from({ length: 20 }, (_, i) => `export const n${i} = ${i};`).join("\n");
		const brandNewWrite = evaluateParentWrite(
			state,
			hardCfg,
			"write",
			{ path: "src/brand-new.ts", content: newContent },
			dir,
		);
		assert.equal(brandNewWrite.allowed, true);
		assert.equal(brandNewWrite.changedLines, 20);
		assert.equal(state.editedFilesThisTurn.size, 2);
		assert.equal(state.editedLinesThisTurn, 22);

		// Doc-only files (.md, .txt, .rst, .adoc) are exempt from caps on BOTH edit and write
		const bigDoc = Array.from({ length: 90 }, (_, i) => `Doc line ${i}`).join("\n") + "\n";
		for (const docPath of ["README.md", "notes.txt", "guide.rst", "spec.adoc"]) {
			const wRes = evaluateParentWrite(state, hardCfg, "write", { path: docPath, content: bigDoc }, dir);
			assert.equal(wRes.allowed, true, `write to ${docPath} must be exempt`);
			const eRes = evaluateParentWrite(
				state,
				hardCfg,
				"edit",
				{ path: docPath, oldText: "old", newText: bigDoc },
				dir,
			);
			assert.equal(eRes.allowed, true, `edit to ${docPath} must be exempt`);
		}
		assert.equal(state.editedFilesThisTurn.size, 2, "doc edits/writes must not consume file cap");
		assert.equal(state.editedLinesThisTurn, 22, "doc edits/writes must not consume line cap");
	});
});

test("Ticket 02 (loosen-enforce): review gate triggers at 3 files or 80 lines; orchestrator_record_review rejects parent-edited diffs once triggered while reviewer is enabled", () => {
	const cfg = enforceConfig();

	// 1. 2 parent-edited files totaling 79 lines -> below 3-file / 80-line trigger
	const belowState = createDelegationState();
	recordFileMutation(belowState, cfg, "src/a.ts", 40, 100);
	recordFileMutation(belowState, cfg, "src/b.ts", 39, 110);
	assert.equal(belowState.reviewRequired, false);
	recordReviewInspection(belowState, 120);
	assert.equal(
		recordMainModelReview(belowState, { verdict: "pass", scope: "a+b", summary: "ok" }, 125, cfg).ok,
		true,
	);

	// 2. 3 parent-edited files totaling 15 lines -> triggers 3-file gate and rejects self-review
	const threeFilesState = createDelegationState();
	recordFileMutation(threeFilesState, cfg, "src/a.ts", 5, 100);
	recordFileMutation(threeFilesState, cfg, "src/b.ts", 5, 110);
	recordFileMutation(threeFilesState, cfg, "src/c.ts", 5, 120);
	assert.equal(threeFilesState.reviewRequired, true);
	assert.equal(threeFilesState.parentEditedReviewDirty, true);
	recordReviewInspection(threeFilesState, 130);
	const rejected3 = recordMainModelReview(
		threeFilesState,
		{ verdict: "pass", scope: "a+b+c", summary: "ok" },
		135,
		cfg,
	);
	assert.equal(rejected3.ok, false);
	assert.match(rejected3.error ?? "", /parent-edited diffs/i);
	assert.match(rejected3.error ?? "", /role: "reviewer"/);

	// 3. 1 parent-edited file with 80 lines -> triggers 80-line gate and rejects self-review
	const eightyLinesState = createDelegationState();
	recordFileMutation(eightyLinesState, cfg, "src/big.ts", 80, 100);
	assert.equal(eightyLinesState.reviewRequired, true);
	recordReviewInspection(eightyLinesState, 110);
	const rejected80 = recordMainModelReview(
		eightyLinesState,
		{ verdict: "pass", scope: "big.ts", summary: "ok" },
		115,
		cfg,
	);
	assert.equal(rejected80.ok, false);
	assert.match(rejected80.error ?? "", /parent-edited diffs/i);

	// 4. Child-edited diff (source: "child") at 3 files / 100 lines -> self-review still allowed
	const childState = createDelegationState();
	recordFileMutation(childState, cfg, "src/a.ts", 40, 100, undefined, { source: "child" });
	recordFileMutation(childState, cfg, "src/b.ts", 30, 110, undefined, { source: "child" });
	recordFileMutation(childState, cfg, "src/c.ts", 30, 120, undefined, { source: "child" });
	assert.equal(childState.reviewRequired, true);
	assert.equal(childState.parentEditedReviewDirty, false);
	recordReviewInspection(childState, 130);
	assert.equal(
		recordMainModelReview(childState, { verdict: "pass", scope: "child diff", summary: "ok" }, 135, cfg).ok,
		true,
	);

	// 5. Parent-edited diff with reviewer role disabled -> self-review allowed as fallback within selfReviewMax
	const disabledReviewerCfg = enforceConfig({
		roles: {
			...cfg.roles,
			reviewer: { ...cfg.roles.reviewer!, enabled: false },
		},
	});
	assert.equal(
		recordMainModelReview(
			eightyLinesState,
			{ verdict: "pass", scope: "big.ts", summary: "fallback ok" },
			140,
			disabledReviewerCfg,
		).ok,
		true,
	);
});

test("RB-3 / AC-3: DEFAULT_DELEGATION_CONFIG.mode defaults to warn and warn mode suppresses code-review gate", () => {
	assert.equal(DEFAULT_DELEGATION_CONFIG.mode, "warn");
	const state = createDelegationState();
	state.testsRequired = true;
	state.reviewRequired = true;
	state.reviewFindingsBlocking = true;
	const warnGate = evaluateCompletionGate(state, DEFAULT_DELEGATION_CONFIG);
	assert.deepEqual(warnGate.pending, ["tests"]);
	assert.equal(warnGate.pending.includes("code-review"), false);
});

test("RB-3 / AC-3: isVerifyCommand accepts bash scripts/test.sh, timeout/env wrappers, and standard runners", () => {
	const cfg = DEFAULT_DELEGATION_CONFIG;
	assert.equal(isVerifyCommand("bash scripts/test.sh", cfg), true);
	assert.equal(isVerifyCommand("sh scripts/test.sh", cfg), true);
	assert.equal(isVerifyCommand("./scripts/test.sh", cfg), true);
	assert.equal(isVerifyCommand("timeout 60 node --test", cfg), true);
	assert.equal(isVerifyCommand("timeout 60s pytest", cfg), true);
	assert.equal(isVerifyCommand("timeout -k 5 30 bash scripts/test.sh", cfg), true);
	assert.equal(isVerifyCommand("FOO=bar timeout 60 npm test", cfg), true);
	assert.equal(isVerifyCommand("env FOO=bar timeout 60 node --test", cfg), true);
	assert.equal(isVerifyCommand("env -i npm test", cfg), true);
	assert.equal(isVerifyCommand("tsc", cfg), true);
	assert.equal(isVerifyCommand("tsc --noEmit", cfg), true);
	assert.equal(isVerifyCommand("npx tsc --noEmit", cfg), true);
	assert.equal(isVerifyCommand("eslint .", cfg), true);
	assert.equal(isVerifyCommand("npx eslint src/", cfg), true);
	assert.equal(isVerifyCommand("eslint --fix .", cfg), false);
	assert.equal(isVerifyCommand("make check", cfg), true);
	assert.equal(isVerifyCommand("pnpm -r test", cfg), true);
	assert.equal(isVerifyCommand("deno test", cfg), true);
	assert.equal(isVerifyCommand("mvn", cfg), false);
	assert.equal(isVerifyCommand("mvn test", cfg), true);
	assert.equal(isVerifyCommand("./mvnw clean verify", cfg), true);
	assert.equal(isVerifyCommand("mvn --version", cfg), false);
	assert.equal(isVerifyCommand("mvn deploy", cfg), false);
	assert.equal(isVerifyCommand("gradle", cfg), false);
	assert.equal(isVerifyCommand("gradle test", cfg), true);
	assert.equal(isVerifyCommand("./gradlew check", cfg), true);
	assert.equal(isVerifyCommand("gradle publish", cfg), false);
	assert.equal(isVerifyCommand("dotnet test", cfg), true);
	assert.equal(isVerifyCommand("rspec", cfg), true);
	assert.equal(isVerifyCommand("timeout 60", cfg), false);
	assert.equal(isVerifyCommand("timeout 60 echo hi", cfg), false);
});

test("RB-3 / AC-3: evaluateReviewDuplication allows parallel reviewers on clean trees or distinct cwds while blocking same dirty cwd", () => {
	const cfg = enforceConfig();
	const cleanState = createDelegationState();
	resetTurnState(cleanState, classifyTurn("Review external repos", cfg));

	// Parallel reviewers on distinct external cwds when clean -> allowed
	const distinctClean = evaluateReviewDuplication(
		cleanState,
		cfg,
		{
			tasks: [
				{ role: "reviewer", cwd: "/tmp/repo-a", task: "Review A" },
				{ role: "reviewer", cwd: "/tmp/repo-b", task: "Review B" },
			],
		},
		{ defaultCwd: "/tmp/workspace" },
	);
	assert.equal(distinctClean.allowed, true);

	// Parallel reviewers on clean working tree -> allowed
	const sameClean = evaluateReviewDuplication(
		cleanState,
		cfg,
		{
			tasks: [
				{ role: "reviewer", cwd: "/tmp/workspace", task: "Review part 1" },
				{ role: "reviewer", cwd: "/tmp/workspace", task: "Review part 2" },
			],
		},
		{ defaultCwd: "/tmp/workspace" },
	);
	assert.equal(sameClean.allowed, true);

	// Dirty working tree on /tmp/workspace: distinct cwds still allowed
	const dirtyState = createDelegationState();
	resetTurnState(dirtyState, classifyTurn("Implement feature", cfg));
	recordFileMutation(dirtyState, cfg, "src/a.ts", 80, 100, "/tmp/workspace", { source: "child" });
	const distinctWithDirty = evaluateReviewDuplication(
		dirtyState,
		cfg,
		{
			tasks: [
				{ role: "reviewer", cwd: "/tmp/workspace", task: "Review workspace" },
				{ role: "reviewer", cwd: "/tmp/external-repo", task: "Review external" },
			],
		},
		{ defaultCwd: "/tmp/workspace" },
	);
	assert.equal(distinctWithDirty.allowed, true);

	// Same dirty working tree -> blocked with duplicate-review-batch
	const sameDirty = evaluateReviewDuplication(
		dirtyState,
		cfg,
		{
			tasks: [
				{ role: "reviewer", cwd: "/tmp/workspace", task: "Review 1" },
				{ role: "reviewer", cwd: "/tmp/workspace", task: "Review 2" },
			],
		},
		{ defaultCwd: "/tmp/workspace" },
	);
	assert.equal(sameDirty.allowed, false);
	assert.equal(sameDirty.kind, "duplicate-review-batch");
});

test("isTestOnlyFilePath identifies standard test directories and test filename conventions", () => {
	assert.equal(isTestOnlyFilePath("tests/isolated/shared/unit/test_security_audit_logging.py"), true);
	assert.equal(isTestOnlyFilePath("test/unit/helper.ts"), true);
	assert.equal(isTestOnlyFilePath("src/__tests__/app.tsx"), true);
	assert.equal(isTestOnlyFilePath("spec/models/user_spec.rb"), true);
	assert.equal(isTestOnlyFilePath("specs/api/v1.spec.ts"), true);
	assert.equal(isTestOnlyFilePath("specs/api/v1.ts"), false);
	assert.equal(isTestOnlyFilePath("spec/models/user.rb"), false);
	assert.equal(isTestOnlyFilePath("spec/openapi.yaml"), false);
	assert.equal(isTestOnlyFilePath("src/app.test.ts"), true);
	assert.equal(isTestOnlyFilePath("src/app.spec.js"), true);
	// H1: absolute paths and parent-traversing paths fail closed
	assert.equal(isTestOnlyFilePath("/repo/tests/isolated/shared/unit/test_all_routers_stage_gated.py"), false);
	assert.equal(isTestOnlyFilePath("../tests/unit/test_foo.py"), false);
	assert.equal(isTestOnlyFilePath("tests/../../auth/login.test.ts"), false);
	// H2: bare test_*.py / *_test.go outside dedicated test dirs and sensitive dirs return false
	assert.equal(isTestOnlyFilePath("pkg/handler_test.go"), false);
	assert.equal(isTestOnlyFilePath("pkg/test_handler.py"), false);
	assert.equal(isTestOnlyFilePath("src/auth/test_helper.py"), false);
	assert.equal(isTestOnlyFilePath("src/auth/login.test.ts"), false);
	assert.equal(isTestOnlyFilePath("src/oauth_client/login.test.ts"), false);
	assert.equal(isTestOnlyFilePath("src/oauth_helper/foo.test.ts"), false);
	assert.equal(isTestOnlyFilePath("tests/security_core/x.py"), false);
	assert.equal(isTestOnlyFilePath(".github/workflows/test_deploy.yml"), false);
	assert.equal(isTestOnlyFilePath("migrations/test_001.sql"), false);
	assert.equal(isTestOnlyFilePath("tests/security/test_auth.py"), false);
	assert.equal(isTestOnlyFilePath("functions/shared/security.py"), false);
	assert.equal(isTestOnlyFilePath("src/app.ts"), false);
	assert.equal(isTestOnlyFilePath("src/testing/helper.ts"), false);
});

test("H1/H2/M1 regression: ancestor test/ dir, sensitive test paths, and non-code test fixtures re-arm code-review", () => {
	const cfg = enforceConfig();

	const setupVerified = (cwd?: string) => {
		const state = createDelegationState();
		resetTurnState(state, classifyTurn("Implement security audit logging", cfg));
		recordFileMutation(state, cfg, "functions/shared/security.py", 40, 100, cwd);
		recordPassedCommand(state, cfg, "pytest", 110, cwd);
		recordChildSettled(state, cfg, {
			runId: "sec-pass",
			status: "completed",
			role: "security-reviewer",
			startedAt: 120,
			finishedAt: 130,
			cwd,
			report: { status: "ok", summary: "Security checks verified" },
		});
		assert.equal(state.reviewVerified, true);
		return state;
	};

	// H1: repo under an ancestor directory named `test/` must NOT match `test/`
	{
		const repoCwd = "/tmp/test/myrepo";
		const state = setupVerified(repoCwd);
		recordFileMutation(state, cfg, "/tmp/test/myrepo/src/auth.py", 5, 140, repoCwd);
		assert.equal(state.reviewVerified, false);
		assert.ok(evaluateCompletionGate(state, cfg).pending.includes("code-review"));
	}

	// H2: bare test_*.py under auth/ and .github/workflows/test_*.yml must re-arm code-review
	for (const sensitivePath of ["src/auth/test_helper.py", ".github/workflows/test_deploy.yml"]) {
		const state = setupVerified();
		recordFileMutation(state, cfg, sensitivePath, 5, 140);
		assert.equal(state.reviewVerified, false, `${sensitivePath} must reset reviewVerified`);
		assert.ok(
			evaluateCompletionGate(state, cfg).pending.includes("code-review"),
			`${sensitivePath} must re-arm code-review`,
		);
	}

	// M1: non-code extension under tests/ (e.g. .yaml, .sh) must NOT preserve reviewVerified
	for (const nonCodePath of ["tests/fixtures/config.yaml", "tests/run_suite.sh"]) {
		const state = setupVerified();
		recordFileMutation(state, cfg, nonCodePath, 5, 140);
		assert.equal(state.reviewVerified, false, `${nonCodePath} must reset reviewVerified`);
		assert.ok(
			evaluateCompletionGate(state, cfg).pending.includes("code-review"),
			`${nonCodePath} must re-arm code-review`,
		);
	}
});

test("H2 regression: outside a git repo, sensitive dir test files and out-of-cwd test files re-arm code-review", async () => {
	const cfg = enforceConfig();
	await withTempDir(async (tmpRoot) => {
		const authDir = path.join(tmpRoot, "src", "auth");
		const oauthDir = path.join(tmpRoot, "src", "oauth_helper");
		await mkdir(authDir, { recursive: true });
		await mkdir(oauthDir, { recursive: true });
		const authTestFile = path.join(authDir, "login.test.ts");
		const oauthTestFile = path.join(oauthDir, "foo.test.ts");
		await writeFile(authTestFile, "export {};\n");
		await writeFile(oauthTestFile, "export {};\n");

		for (const targetFile of [authTestFile, oauthTestFile]) {
			const state = createDelegationState();
			resetTurnState(state, classifyTurn("Implement security audit logging", cfg));
			recordFileMutation(state, cfg, path.join(tmpRoot, "app.ts"), 90, 100, tmpRoot);
			recordPassedCommand(state, cfg, "npm test", 110, tmpRoot);
			recordChildSettled(state, cfg, {
				runId: "sec-pass",
				status: "completed",
				role: "security-reviewer",
				startedAt: 120,
				finishedAt: 130,
				cwd: tmpRoot,
				report: { status: "ok", summary: "Clean pass" },
			});
			assert.equal(state.reviewVerified, true);

			recordFileMutation(state, cfg, targetFile, 5, 140, tmpRoot);
			assert.equal(state.reviewVerified, false, `${targetFile} must reset reviewVerified`);
			assert.ok(
				evaluateCompletionGate(state, cfg).pending.includes("code-review"),
				`${targetFile} must re-arm code-review`,
			);
		}

		// Out-of-cwd test file outside any git repo must fail closed (re-arm code-review)
		const outsideDir = path.join(tmpRoot, "outside", "tests");
		const projectDir = path.join(tmpRoot, "project");
		await mkdir(outsideDir, { recursive: true });
		await mkdir(projectDir, { recursive: true });
		const outsideTestFile = path.join(outsideDir, "helper.test.ts");
		await writeFile(outsideTestFile, "export {};\n");

		const state = createDelegationState();
		resetTurnState(state, classifyTurn("Implement security audit logging", cfg));
		recordFileMutation(state, cfg, path.join(projectDir, "app.ts"), 90, 100, projectDir);
		recordPassedCommand(state, cfg, "npm test", 110, projectDir);
		recordChildSettled(state, cfg, {
			runId: "sec-pass-outside",
			status: "completed",
			role: "security-reviewer",
			startedAt: 120,
			finishedAt: 130,
			cwd: projectDir,
			report: { status: "ok", summary: "Clean pass" },
		});
		assert.equal(state.reviewVerified, true);

		recordFileMutation(state, cfg, outsideTestFile, 5, 140, projectDir);
		assert.equal(state.reviewVerified, false);
		assert.ok(evaluateCompletionGate(state, cfg).pending.includes("code-review"));
	});
});

test("Delta-aware post-review test-only edit preserves reviewVerified while re-arming tests", () => {
	const cfg = enforceConfig();
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement security audit logging", cfg));

	// Production security file edited and tested
	recordFileMutation(state, cfg, "functions/shared/security.py", 40, 100);
	recordPassedCommand(state, cfg, "pytest", 110);
	assert.equal(state.reviewRequired, true);
	assert.equal(state.reviewVerified, false);

	// Clean passing security-reviewer
	recordChildSettled(state, cfg, {
		runId: "sec-pass",
		status: "completed",
		role: "security-reviewer",
		startedAt: 120,
		finishedAt: 130,
		report: {
			status: "ok",
			summary: "Security checks verified",
		},
	});
	assert.equal(state.hasCompletedReview, true);
	assert.equal(state.reviewVerified, true);
	assert.equal(state.reviewFindingsBlocking, false);

	// Follow-up edit to a test file whose name matches 'security' still preserves reviewVerified
	recordFileMutation(state, cfg, "tests/isolated/shared/unit/test_security_audit_logging.py", 25, 140);
	assert.equal(state.reviewVerified, true);
	assert.equal(state.testsRequired, true);
	assert.equal(state.testsVerified, false);

	const pendingTestsGate = evaluateCompletionGate(state, cfg);
	assert.deepEqual(pendingTestsGate.pending, ["tests"]);

	// Re-running tests clears the gate without re-arming code-review
	recordPassedCommand(state, cfg, "pytest", 150);
	const settledGate = evaluateCompletionGate(state, cfg);
	assert.deepEqual(settledGate.pending, []);
	assert.equal(settledGate.reason, "");
});

test("Post-review edit to a production file resets reviewVerified and re-arms code-review", () => {
	const cfg = enforceConfig();
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature", cfg));

	recordFileMutation(state, cfg, "functions/shared/security.py", 40, 100);
	recordPassedCommand(state, cfg, "pytest", 110);
	recordChildSettled(state, cfg, {
		runId: "sec-pass",
		status: "completed",
		role: "security-reviewer",
		startedAt: 120,
		finishedAt: 130,
		report: { status: "ok", summary: "Clean pass" },
	});
	assert.equal(state.reviewVerified, true);

	// Production security file edit resets reviewVerified
	recordFileMutation(state, cfg, "functions/shared/security.py", 5, 140);
	assert.equal(state.reviewVerified, false);
	const secGate = evaluateCompletionGate(state, cfg);
	assert.ok(secGate.pending.includes("code-review"));

	// Re-verify, then edit a non-security production file -> also resets reviewVerified
	recordPassedCommand(state, cfg, "pytest", 145);
	recordChildSettled(state, cfg, {
		runId: "sec-pass-2",
		status: "completed",
		role: "security-reviewer",
		startedAt: 150,
		finishedAt: 160,
		report: { status: "ok", summary: "Clean pass 2" },
	});
	assert.equal(state.reviewVerified, true);

	recordFileMutation(state, cfg, "src/app.ts", 5, 170);
	assert.equal(state.reviewVerified, false);
	const appGate = evaluateCompletionGate(state, cfg);
	assert.ok(appGate.pending.includes("code-review"));
});

test("Editing a test file after a blocking review does not falsely verify review", () => {
	const cfg = enforceConfig();
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature", cfg));

	recordFileMutation(state, cfg, "src/feature.ts", 85, 100);
	recordPassedCommand(state, cfg, "npm test", 110);
	recordChildSettled(state, cfg, {
		runId: "rev-blocked",
		status: "completed",
		role: "reviewer",
		startedAt: 120,
		finishedAt: 130,
		report: {
			status: "blocked",
			summary: "Missing validation",
			unresolved: ["Validate input before saving"],
		},
	});
	assert.equal(state.reviewVerified, false);
	assert.equal(state.reviewFindingsBlocking, true);

	recordFileMutation(state, cfg, "tests/feature.test.ts", 15, 140);
	assert.equal(state.reviewVerified, false);
	assert.equal(state.reviewFindingsBlocking, true);
	assert.equal(state.testsRequired, true);
	assert.equal(state.testsVerified, false);
});

test("formatDelegationSection includes settle-after-pass directive in rule 5", () => {
	const section = formatDelegationSection(enforceConfig());
	assert.match(
		section,
		/once reviewer\/security-reviewer passes with no blocking findings, settle directly without extra coder polish cycles unless requested\./,
	);
});

test("RB-1 / AC-1: gitignored files (including .jsonl and auth/security .py) do not arm gates or reset verified flags, while tracked files and gitignored symlinks to tracked files still arm gates", async () => {
	const cfg = enforceConfig();
	await withTempDir(async (root) => {
		execFileSync("git", ["init", "-q"], { cwd: root });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
		execFileSync("git", ["config", "user.name", "Test User"], { cwd: root });

		await mkdir(path.join(root, ".agent", "bench", "results", "fast-disc-auth-bypass"), { recursive: true });
		await mkdir(path.join(root, "src"), { recursive: true });
		await writeFile(path.join(root, ".gitignore"), ".agent/bench/results/\n*.ignored.py\nignored-link.ts\n");
		await writeFile(path.join(root, "src", "tracked.ts"), "export const x = 1;\n");
		execFileSync("git", ["add", ".gitignore", "src/tracked.ts"], { cwd: root });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });

		const ignoredJsonl = ".agent/bench/results/fast-disc-auth-bypass/session.jsonl";
		const ignoredSensitivePy = ".agent/bench/results/fast-disc-auth-bypass/security_eval.py";
		await writeFile(path.join(root, ignoredJsonl), '{"event":"start"}\n');
		await writeFile(path.join(root, ignoredSensitivePy), "def check_auth(): pass\n");

		// Implement turn: gitignored .jsonl and .py must not arm gates or reset verified flags
		const implState = createDelegationState();
		implState.reviewVerified = true;
		implState.testsVerified = true;
		recordFileMutation(implState, cfg, ignoredJsonl, 20, 100, root, { turnMode: "implement" });
		recordFileMutation(implState, cfg, ignoredSensitivePy, 20, 110, root, { turnMode: "implement" });
		assert.equal(implState.testsRequired, false);
		assert.equal(implState.reviewRequired, false);
		assert.equal(implState.securitySensitiveDirty, false);
		assert.equal(implState.reviewVerified, true);
		assert.equal(implState.testsVerified, true);
		assert.equal(implState.dirtyReviewFiles.size, 0);

		// Security turn: gitignored .jsonl and .py must not arm gates or reset verified flags
		const secState = createDelegationState();
		secState.reviewVerified = true;
		secState.testsVerified = true;
		recordFileMutation(secState, cfg, ignoredJsonl, 20, 100, root, { turnMode: "security" });
		recordFileMutation(secState, cfg, ignoredSensitivePy, 20, 110, root, { turnMode: "security" });
		assert.equal(secState.testsRequired, false);
		assert.equal(secState.reviewRequired, false);
		assert.equal(secState.securitySensitiveDirty, false);
		assert.equal(secState.reviewVerified, true);
		assert.equal(secState.testsVerified, true);
		assert.equal(secState.dirtyReviewFiles.size, 0);

		// Gitignored symlink pointing to a tracked file MUST resolve target first and still arm gates
		await symlink(path.join(root, "src", "tracked.ts"), path.join(root, "ignored-link.ts"));
		const symState = createDelegationState();
		recordFileMutation(symState, cfg, "ignored-link.ts", 5, 120, root, { turnMode: "security" });
		assert.equal(symState.testsRequired, true);
		assert.equal(symState.reviewRequired, true);
		assert.equal(symState.securitySensitiveDirty, true);
	});
});

test("RB-5: tracked .jsonl files arm gates normally while untracked or gitignored .jsonl does not", async () => {
	const cfg = enforceConfig();
	await withTempDir(async (root) => {
		execFileSync("git", ["init", "-q"], { cwd: root });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
		execFileSync("git", ["config", "user.name", "Test User"], { cwd: root });
		await mkdir(path.join(root, "logs", "auth"), { recursive: true });
		await mkdir(path.join(root, "data"), { recursive: true });
		await writeFile(path.join(root, ".gitignore"), "logs/ignored.jsonl\n");
		await writeFile(path.join(root, "logs", "auth", "trace.jsonl"), '{"ok":true}\n');
		await writeFile(path.join(root, "logs", "auth", "audit.JSONL"), '{"ok":true}\n');
		await writeFile(path.join(root, "data", "fixtures.jsonl"), '{"id":1}\n');
		await writeFile(path.join(root, "logs", "ignored.jsonl"), '{"ignored":true}\n');
		await writeFile(path.join(root, "logs", "auth", "untracked.jsonl"), '{"untracked":true}\n');
		await writeFile(path.join(root, "data", "untracked.jsonl"), '{"untracked":true}\n');
		execFileSync("git", ["add", ".gitignore", "logs/auth/trace.jsonl", "logs/auth/audit.JSONL", "data/fixtures.jsonl"], {
			cwd: root,
		});
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });

		// Tracked .jsonl in sensitive path / security turn arms gates and resets verified flags
		const state = createDelegationState();
		state.reviewVerified = true;
		state.testsVerified = true;
		recordFileMutation(state, cfg, "logs/auth/trace.jsonl", 50, 100, root, { turnMode: "security" });
		assert.equal(state.reviewRequired, true);
		assert.equal(state.securitySensitiveDirty, true);
		assert.equal(state.reviewVerified, false);
		assert.equal(state.dirtyReviewFiles.size, 1);

		// Case-insensitive .JSONL in sensitive path also arms gates in implement turn
		const implSensitiveState = createDelegationState();
		implSensitiveState.reviewVerified = true;
		recordFileMutation(implSensitiveState, cfg, "logs/auth/audit.JSONL", 10, 110, root, { turnMode: "implement" });
		assert.equal(implSensitiveState.reviewRequired, true);
		assert.equal(implSensitiveState.reviewVerified, false);

		// Tracked .jsonl when .jsonl is in reviewExtensions arms review gate
		const customCfg: DelegationConfig = {
			...cfg,
			reviewExtensions: [...cfg.reviewExtensions, ".jsonl"],
		};
		const extState = createDelegationState();
		recordFileMutation(extState, customCfg, "data/fixtures.jsonl", 80, 120, root, { turnMode: "implement" });
		assert.equal(extState.reviewRequired, true);
		assert.equal(extState.dirtyReviewFiles.size, 1);

		// Gitignored .jsonl remains excluded even in security turn
		const ignoredState = createDelegationState();
		ignoredState.reviewVerified = true;
		ignoredState.testsVerified = true;
		recordFileMutation(ignoredState, customCfg, "logs/ignored.jsonl", 50, 130, root, { turnMode: "security" });
		assert.equal(ignoredState.reviewRequired, false);
		assert.equal(ignoredState.securitySensitiveDirty, false);
		assert.equal(ignoredState.reviewVerified, true);
		assert.equal(ignoredState.dirtyReviewFiles.size, 0);

		// Untracked non-ignored .jsonl does NOT arm gates or clear evidence (even in security turn / sensitive path)
		const untrackedState = createDelegationState();
		untrackedState.reviewVerified = true;
		untrackedState.testsVerified = true;
		untrackedState.verifiedCommandsSinceLastEdit = ["pytest tests/"];
		untrackedState.skippedTestWarnings = ["pytest tests/: 1 skipped"];
		recordFileMutation(untrackedState, customCfg, "logs/auth/untracked.jsonl", 50, 140, root, { turnMode: "security" });
		recordFileMutation(untrackedState, customCfg, "data/untracked.jsonl", 50, 145, root, { turnMode: "implement" });
		assert.equal(untrackedState.reviewRequired, false);
		assert.equal(untrackedState.securitySensitiveDirty, false);
		assert.equal(untrackedState.testsRequired, false);
		assert.equal(untrackedState.mutatedFilesThisTurn, false);
		assert.equal(untrackedState.reviewVerified, true);
		assert.equal(untrackedState.testsVerified, true);
		assert.deepEqual(untrackedState.verifiedCommandsSinceLastEdit, ["pytest tests/"]);
		assert.deepEqual(untrackedState.skippedTestWarnings, ["pytest tests/: 1 skipped"]);
		assert.equal(untrackedState.dirtyReviewFiles.size, 0);

		// Batched recordFileMutations checks git ls-files once per worktree and fails closed on error
		const trackedCalls: Array<{ root: string; paths: string[] }> = [];
		const batchState = createDelegationState();
		recordFileMutations(
			batchState,
			customCfg,
			[
				{ filePath: "logs/auth/trace.jsonl", changedLines: 20, at: 150, cwd: root },
				{ filePath: "data/fixtures.jsonl", changedLines: 20, at: 151, cwd: root },
				{ filePath: "logs/auth/untracked.jsonl", changedLines: 20, at: 152, cwd: root },
				{ filePath: "logs/ignored.jsonl", changedLines: 20, at: 153, cwd: root },
			],
			{
				gitTrackedRunner: (effectiveRoot, relPaths) => {
					trackedCalls.push({ root: effectiveRoot, paths: [...relPaths] });
					return runGitTrackedBatch(effectiveRoot, relPaths);
				},
			},
		);
		assert.equal(trackedCalls.length, 1);
		assert.deepEqual(new Set(trackedCalls[0]!.paths), new Set(["logs/auth/trace.jsonl", "data/fixtures.jsonl", "logs/auth/untracked.jsonl"]));
		assert.equal(batchState.dirtyReviewFiles.size, 2);

		const failClosedState = createDelegationState();
		recordFileMutations(
			failClosedState,
			customCfg,
			[{ filePath: "logs/auth/untracked.jsonl", changedLines: 20, at: 160, cwd: root }],
			{
				gitTrackedRunner: () => {
					throw new Error("ETIMEDOUT");
				},
			},
		);
		assert.equal(failClosedState.reviewRequired, true);
		assert.equal(failClosedState.dirtyReviewFiles.size, 1);
	});
});

test("RB-1: outside a git repository, git-ignore check fails closed and still arms gates", async () => {
	const cfg = enforceConfig();
	await withTempDir(async (nonGitRoot) => {
		await mkdir(path.join(nonGitRoot, "auth"), { recursive: true });
		await writeFile(path.join(nonGitRoot, ".gitignore"), "auth/\n");
		await writeFile(path.join(nonGitRoot, "auth", "login.py"), "def login(): pass\n");

		const state = createDelegationState();
		recordFileMutation(state, cfg, "auth/login.py", 10, 100, nonGitRoot, { turnMode: "security" });
		assert.equal(state.testsRequired, true);
		assert.equal(state.reviewRequired, true);
		assert.equal(state.securitySensitiveDirty, true);
	});
});

test("RB-2 / AC-3: isVerifyCommand accepts ruff check, path-prefixed ruff check, and chained cd && pytest && ruff while rejecting mutating/unsafe chains", async () => {
	const cfg = enforceConfig();

	// Positive cases
	assert.equal(isVerifyCommand("ruff check .", cfg), true);
	assert.equal(isVerifyCommand(".venv/bin/ruff check functions/", cfg), true);
	assert.equal(isVerifyCommand("/opt/venv/bin/ruff check functions/", cfg), true);
	assert.equal(
		isVerifyCommand("cd /tmp/wt && .venv/bin/pytest -q && .venv/bin/ruff check functions/", cfg),
		true,
	);

	// Negative cases
	assert.equal(isVerifyCommand("ruff check --fix .", cfg), false);
	assert.equal(isVerifyCommand("ruff check --unsafe-fixes .", cfg), false);
	assert.equal(isVerifyCommand("ruff format .", cfg), false);
	// Ticket 04 (RB-4): && chains with a valid verify stage are accepted and guarded by reconcileBashSnapshot for mutations;
	// unsafe chains (||, ;, &, $(...), output redirection) remain rejected by isVerifyCommand.
	assert.equal(isVerifyCommand("pytest && echo ok > out.txt", cfg), false);
	assert.equal(isVerifyCommand("pytest && $(echo ok)", cfg), false);
	assert.equal(isVerifyCommand("pytest || true", cfg), false);
	assert.equal(isVerifyCommand("pytest; echo ok", cfg), false);
	assert.equal(isVerifyCommand("pytest &", cfg), false);

	// recordPassedCommand clears dirtyTestCwds for the cd target on chained pytest && ruff
	await withTempDir(async (root) => {
		const mainRepo = path.join(root, "main");
		const wt = path.join(root, "wt");
		await mkdir(path.join(mainRepo, ".git"), { recursive: true });
		await mkdir(path.join(wt, ".git"), { recursive: true });

		const state = createDelegationState("implement", cfg);
		recordFileMutation(state, cfg, path.join(wt, "functions", "app.py"), 5, 100, wt);
		assert.equal(state.testsRequired, true);
		assert.equal(state.testsVerified, false);
		assert.equal(state.dirtyTestCwds.size, 1);

		const cmd = `cd ${wt} && .venv/bin/pytest -q && .venv/bin/ruff check functions/`;
		assert.equal(recordPassedCommand(state, cfg, cmd, 110, null, mainRepo), true);
		assert.equal(state.testsVerified, true);
		assert.equal(state.dirtyTestCwds.size, 0);
	});
});

test("RB-2: security-reviewer baseline skills mount interrogate only (excluding review-change) in parity with formatDelegationSection", () => {
	const secBaseline = getRoleBaselineSkills("security-reviewer");
	assert.deepEqual(secBaseline, ["interrogate"]);
	assert.equal(secBaseline.includes("review-change"), false);
	const section = formatDelegationSection(enforceConfig());
	assert.match(section, /`security-reviewer`:\s*`interrogate`\)/);
	assert.doesNotMatch(section, /`security-reviewer`:\s*`interrogate`\/`review-change`/);
});

test("Fix 2: recordPassedCommand surfaces non-zero skipped test counts into formatReviewEvidenceBundle and clears on edit or clearDirtyState", () => {
	const state = createDelegationState();
	assert.deepEqual(state.skippedTestWarnings, []);

	recordFileMutation(state, DEFAULT_DELEGATION_CONFIG, "src/feature.ts", 10, 100);

	// Clean pass and explicit 0 skipped must NOT emit a warning
	assert.equal(
		recordPassedCommand(state, DEFAULT_DELEGATION_CONFIG, "pytest tests/a.py", 110, null, undefined, "23 passed in 1.2s"),
		true,
	);
	assert.equal(
		recordPassedCommand(
			state,
			DEFAULT_DELEGATION_CONFIG,
			"pytest tests/b.py",
			111,
			null,
			undefined,
			"=== 23 passed, 0 skipped ===",
		),
		true,
	);
	assert.deepEqual(state.skippedTestWarnings, []);
	const cleanBundle = formatReviewEvidenceBundle({
		changedFiles: [...state.dirtyReviewFiles],
		verifiedCommands: state.verifiedCommandsSinceLastEdit,
		skippedTestWarnings: state.skippedTestWarnings,
	});
	assert.doesNotMatch(cleanBundle, /Skipped-test warnings/i);

	// Non-zero skipped count (pytest, node --test, jest/vitest) DOES emit a warning
	assert.equal(
		recordPassedCommand(
			state,
			DEFAULT_DELEGATION_CONFIG,
			"pytest tests/c.py",
			112,
			null,
			undefined,
			"=== 23 passed, 7 skipped in 1.2s ===",
		),
		true,
	);
	assert.equal(state.skippedTestWarnings.length, 1);
	assert.match(state.skippedTestWarnings[0]!, /pytest tests\/c\.py: 7 skipped/);

	assert.equal(
		recordPassedCommand(
			state,
			DEFAULT_DELEGATION_CONFIG,
			"node --test test/c.test.ts",
			113,
			null,
			undefined,
			"# tests 10\n# pass 7\n# skipped 3\n",
		),
		true,
	);
	assert.equal(state.skippedTestWarnings.length, 2);
	assert.match(state.skippedTestWarnings[1]!, /node --test test\/c\.test\.ts: 3 skipped/);

	const warnedBundle = formatReviewEvidenceBundle({
		changedFiles: [...state.dirtyReviewFiles],
		verifiedCommands: state.verifiedCommandsSinceLastEdit,
		skippedTestWarnings: state.skippedTestWarnings,
	});
	assert.match(warnedBundle, /Skipped-test warnings:.*pytest tests\/c\.py: 7 skipped.*node --test test\/c\.test\.ts: 3 skipped/);
	assert.match(warnedBundle, /inspect whether newly added tests are silently skipping/);

	// Subsequent code edit clears skippedTestWarnings
	recordFileMutation(state, DEFAULT_DELEGATION_CONFIG, "src/feature.ts", 4, 200);
	assert.deepEqual(state.skippedTestWarnings, []);

	// Re-arm and verify clearDirtyState clears skippedTestWarnings
	assert.equal(
		recordPassedCommand(
			state,
			DEFAULT_DELEGATION_CONFIG,
			"pytest tests/c.py",
			210,
			null,
			undefined,
			"=== 10 passed, 2 skipped in 0.5s ===",
		),
		true,
	);
	assert.equal(state.skippedTestWarnings.length, 1);
	clearDirtyState(state);
	assert.deepEqual(state.skippedTestWarnings, []);
});

test("RB-4: anchored skipped-test parser detects pytest (standard & -rs), jest/vitest, node:test, Go, and Cargo while rejecting non-test prose", () => {
	const cases: { command: string; output: string; expectedWarning: string | null }[] = [
		// pytest standard summary
		{
			command: "pytest tests/a.py",
			output: "=========================== 23 passed, 7 skipped in 1.23s ============================",
			expectedWarning: "pytest tests/a.py: 7 skipped",
		},
		// pytest -rs summary without === footer
		{
			command: "pytest -rs tests/b.py",
			output: "SKIPPED [3] tests/b.py:14: requires network\n",
			expectedWarning: "pytest -rs tests/b.py: 3 skipped",
		},
		// pytest -rs with === footer must not double-count
		{
			command: "pytest -rs tests/b2.py",
			output: "SKIPPED [2] tests/b2.py:10: reason\n=== 4 passed, 2 skipped in 0.2s ===",
			expectedWarning: "pytest -rs tests/b2.py: 2 skipped",
		},
		// pytest -q borderless summaries
		{
			command: "pytest -q tests/q1.py",
			output: ".....ss\n5 passed, 2 skipped in 0.12s\n",
			expectedWarning: "pytest -q tests/q1.py: 2 skipped",
		},
		{
			command: "pytest -q tests/q2.py",
			output: "s\n1 skipped in 0.01s\n",
			expectedWarning: "pytest -q tests/q2.py: 1 skipped",
		},
		{
			command: "pytest -q tests/q3.py",
			output: "2 failed, 1 passed, 3 skipped, 1 xfailed in 1.23s",
			expectedWarning: "pytest -q tests/q3.py: 3 skipped",
		},
		// jest summary
		{
			command: "npx jest",
			output: "Tests:       4 skipped, 12 passed, 16 total",
			expectedWarning: "npx jest: 4 skipped",
		},
		// vitest summary
		{
			command: "npx vitest run",
			output: "      Tests  5 skipped | 10 passed (15)",
			expectedWarning: "npx vitest run: 5 skipped",
		},
		// node:test # and ℹ
		{
			command: "node --test a.test.ts",
			output: "# tests 10\n# pass 7\n# skipped 3\n",
			expectedWarning: "node --test a.test.ts: 3 skipped",
		},
		{
			command: "node --test b.test.ts",
			output: "ℹ tests 8\nℹ pass 6\nℹ skipped 2\n",
			expectedWarning: "node --test b.test.ts: 2 skipped",
		},
		// Go test --- SKIP: (count occurrences)
		{
			command: "go test ./...",
			output: "=== RUN   TestA\n--- SKIP: TestA (0.00s)\n=== RUN   TestB\n--- SKIP: TestB (0.00s)\nok  pkg 0.1s",
			expectedWarning: "go test ./...: 2 skipped",
		},
		// Cargo test ignored
		{
			command: "cargo test",
			output: "test result: ok. 12 passed; 0 failed; 6 ignored; 0 measured; 0 filtered out; finished in 0.01s",
			expectedWarning: "cargo test: 6 skipped",
		},
		// ANSI colored summary
		{
			command: "pytest tests/ansi.py",
			output: "\x1b[32m=== 5 passed, 1 skipped in 0.1s ===\x1b[0m",
			expectedWarning: "pytest tests/ansi.py: 1 skipped",
		},
		// 0 skipped / 0 ignored must NOT warn
		{
			command: "pytest tests/zero.py",
			output: "=== 10 passed, 0 skipped in 0.2s ===",
			expectedWarning: null,
		},
		{
			command: "cargo test --lib",
			output: "test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out",
			expectedWarning: null,
		},
		// False-positive non-test prose must NOT warn
		{
			command: "pytest tests/prose1.py",
			output: "Skipped 3 files (cached)\n=== 5 passed in 0.1s ===",
			expectedWarning: null,
		},
		{
			command: "pytest tests/prose2.py",
			output: "[migrate] skipped 2 already-applied migrations\n=== 5 passed in 0.1s ===",
			expectedWarning: null,
		},
		{
			command: "pytest -q tests/prose3.py",
			output: "Skipped 2 files in 3s\n2 files skipped in 3s\nProcessed 5 passed, 2 skipped in 0.12s\n0 skipped in 0.01s\n5 passed in 0.12s\n",
			expectedWarning: null,
		},
	];

	for (const tc of cases) {
		const state = createDelegationState();
		recordFileMutation(state, DEFAULT_DELEGATION_CONFIG, "src/app.ts", 5, 100);
		recordPassedCommand(state, DEFAULT_DELEGATION_CONFIG, tc.command, 110, null, undefined, tc.output);
		if (tc.expectedWarning === null) {
			assert.deepEqual(state.skippedTestWarnings, [], `Expected no warning for output: ${tc.output}`);
		} else {
			assert.deepEqual(state.skippedTestWarnings, [tc.expectedWarning], `Expected warning for output: ${tc.output}`);
		}
	}
});

test("RB-3: recordChildSettled propagates cmd.skippedCount into skippedTestWarnings (dedup + cap 8) and tolerates omitted skippedCount", () => {
	const state = createDelegationState();
	const now = 1_000;

	// Backward-compatible child summary without skippedCount
	recordChildSettled(state, DEFAULT_DELEGATION_CONFIG, {
		runId: "run-legacy",
		role: "coder",
		status: "completed",
		startedAt: now,
		finishedAt: now + 50,
		activitySummary: {
			editedFiles: [{ path: "src/a.ts", changedLines: 10, lastEditAt: now + 10 }],
			passedCommands: [{ command: "node --test", at: now + 20 }],
		},
	});
	assert.deepEqual(state.skippedTestWarnings, []);

	// Child summary with skippedCount populates skippedTestWarnings + review evidence bundle
	recordChildSettled(state, DEFAULT_DELEGATION_CONFIG, {
		runId: "run-skipped",
		role: "coder",
		status: "completed",
		startedAt: now + 100,
		finishedAt: now + 150,
		activitySummary: {
			editedFiles: [{ path: "src/b.ts", changedLines: 10, lastEditAt: now + 110 }],
			passedCommands: [
				{ command: "pytest tests/b.py", at: now + 120, skippedCount: 3 },
				{ command: "pytest tests/b.py", at: now + 125, skippedCount: 3 }, // duplicate
			],
		},
	});
	assert.deepEqual(state.skippedTestWarnings, ["pytest tests/b.py: 3 skipped"]);

	const bundle = formatReviewEvidenceBundle({
		changedFiles: [...state.dirtyReviewFiles],
		verifiedCommands: state.verifiedCommandsSinceLastEdit,
		skippedTestWarnings: state.skippedTestWarnings,
	});
	assert.match(bundle, /Skipped-test warnings:.*pytest tests\/b\.py: 3 skipped/);

	// Cap at 8 warnings
	for (let i = 0; i < 10; i++) {
		recordChildSettled(state, DEFAULT_DELEGATION_CONFIG, {
			runId: `run-cap-${i}`,
			role: "coder",
			status: "completed",
			startedAt: now + 200 + i * 10,
			finishedAt: now + 205 + i * 10,
			activitySummary: {
				editedFiles: [],
				passedCommands: [{ command: `pytest tests/cap_${i}.py`, at: now + 202 + i * 10, skippedCount: i + 1 }],
			},
		});
	}
	assert.equal(state.skippedTestWarnings.length, 8);
});

test("RB-6: recordChildSettled and recordFileMutations batch git check-ignore once per worktree and fail closed on error/timeout", async () => {
	const cfg = enforceConfig();
	await withTempDir(async (root) => {
		const wt1 = path.join(root, "wt1");
		const wt2 = path.join(root, "wt2");
		await mkdir(path.join(wt1, "src"), { recursive: true });
		await mkdir(path.join(wt1, "logs"), { recursive: true });
		await mkdir(path.join(wt2, "src"), { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: wt1 });
		execFileSync("git", ["init", "-q"], { cwd: wt2 });
		await writeFile(path.join(wt1, ".gitignore"), "logs/\n");
		await writeFile(path.join(wt1, "src", "a.ts"), "export const a = 1;\n");
		await writeFile(path.join(wt1, "src", "b.ts"), "export const b = 2;\n");
		await writeFile(path.join(wt1, "src", "c.ts"), "export const c = 3;\n");
		await writeFile(path.join(wt1, "logs", "run.jsonl"), "{}\n");
		await writeFile(path.join(wt1, "logs", "debug.py"), "x = 1\n");
		await writeFile(path.join(wt2, "src", "d.ts"), "export const d = 4;\n");

		// 1. Real git check-ignore -z --stdin batching via runGitCheckIgnoreBatch
		const ignored = runGitCheckIgnoreBatch(wt1, [
			"src/a.ts",
			"logs/run.jsonl",
			"logs/debug.py",
			"src/b.ts",
		]);
		assert.deepEqual(new Set(ignored), new Set(["logs/run.jsonl", "logs/debug.py"]));

		// 2. recordChildSettled with 5 files in wt1 invokes git check-ignore runner exactly once
		const calls: Array<{ root: string; paths: string[] }> = [];
		const spyRunner = (effectiveRoot: string, relPaths: readonly string[]): ReadonlySet<string> => {
			calls.push({ root: effectiveRoot, paths: [...relPaths] });
			return runGitCheckIgnoreBatch(effectiveRoot, relPaths);
		};
		const settledState = createDelegationState();
		recordChildSettled(
			settledState,
			cfg,
			{
				runId: "batch-1",
				role: "coder",
				status: "completed",
				startedAt: 100,
				finishedAt: 200,
				cwd: wt1,
				activitySummary: {
					editedFiles: [
						{ path: "src/a.ts", changedLines: 10 },
						{ path: "src/b.ts", changedLines: 20 },
						{ path: "src/c.ts", changedLines: 55 },
						{ path: "logs/run.jsonl", changedLines: 30 },
						{ path: "logs/debug.py", changedLines: 40 },
					],
					passedCommands: [],
				},
			},
			null,
			wt1,
			{ gitCheckIgnoreRunner: spyRunner },
		);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.paths.length, 5);
		assert.equal(settledState.dirtyReviewFiles.size, 3);
		assert.equal(settledState.reviewRequired, true);
		assert.equal(settledState.testsRequired, true);

		// 3. recordFileMutations across 2 worktrees invokes runner once per worktree
		const multiCalls: Array<{ root: string; paths: string[] }> = [];
		const multiState = createDelegationState();
		recordFileMutations(
			multiState,
			cfg,
			[
				{ filePath: path.join(wt1, "src/a.ts"), changedLines: 10, at: 100, cwd: wt1 },
				{ filePath: path.join(wt1, "src/b.ts"), changedLines: 10, at: 110, cwd: wt1 },
				{ filePath: path.join(wt2, "src/d.ts"), changedLines: 10, at: 120, cwd: wt2 },
			],
			{
				gitCheckIgnoreRunner: (effectiveRoot, relPaths) => {
					multiCalls.push({ root: effectiveRoot, paths: [...relPaths] });
					return runGitCheckIgnoreBatch(effectiveRoot, relPaths);
				},
			},
		);
		assert.equal(multiCalls.length, 2);
		assert.equal(multiState.dirtyReviewFiles.size, 3);

		// 4. Fail-closed on runner error/timeout: all files arm gates
		const failState = createDelegationState();
		recordFileMutations(
			failState,
			cfg,
			[
				{ filePath: "logs/debug.py", changedLines: 10, at: 100, cwd: wt1 },
				{ filePath: "src/a.ts", changedLines: 10, at: 110, cwd: wt1 },
			],
			{
				gitCheckIgnoreRunner: () => {
					throw new Error("ETIMEDOUT");
				},
			},
		);
		assert.equal(failState.testsRequired, true);
		assert.equal(failState.dirtyReviewFiles.size, 2);

		// 5. Real runGitCheckIgnoreBatch fails closed on invalid/non-git directory
		const nonGitDir = path.join(root, "not-a-git-repo");
		await mkdir(nonGitDir, { recursive: true });
		assert.equal(runGitCheckIgnoreBatch(nonGitDir, ["a.ts"]).size, 0);
	});
});

test("RB-7: post-review test-only edit preserves reviewVerified, re-arms testsVerified, and clears skippedTestWarnings and verifiedCommandsSinceLastEdit", () => {
	const cfg = enforceConfig();
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature X", cfg));

	recordFileMutation(state, cfg, "src/feature.ts", 85, 100);
	recordPassedCommand(state, cfg, "pytest tests/feature_test.py", 110, null, undefined, "=== 10 passed, 2 skipped in 0.2s ===");
	assert.equal(state.testsVerified, true);
	assert.equal(state.skippedTestWarnings.length, 1);
	assert.equal(state.verifiedCommandsSinceLastEdit.length, 1);

	recordChildSettled(state, cfg, {
		runId: "rev-rb7",
		status: "completed",
		role: "reviewer",
		startedAt: 120,
		finishedAt: 130,
		report: { status: "ok", summary: "LGTM" },
	});
	assert.equal(state.reviewVerified, true);

	// Post-review test-only edit
	recordFileMutation(state, cfg, "tests/feature.test.ts", 15, 140);
	assert.equal(state.reviewVerified, true);
	assert.equal(state.testsVerified, false);
	assert.deepEqual(state.skippedTestWarnings, []);
	assert.deepEqual(state.verifiedCommandsSinceLastEdit, []);
});

test("RB-8: post-review edit under spec/ or specs/ (non-test filename) invalidates reviewVerified while tests/ and *.spec.* remain test-only", () => {
	const cfg = enforceConfig();
	const setupVerified = () => {
		const state = createDelegationState();
		resetTurnState(state, classifyTurn("Implement API endpoint", cfg));
		recordFileMutation(state, cfg, "src/api.ts", 85, 100);
		recordPassedCommand(state, cfg, "npm test", 110);
		recordChildSettled(state, cfg, {
			runId: "rev-rb8",
			status: "completed",
			role: "reviewer",
			startedAt: 120,
			finishedAt: 130,
			report: { status: "ok", summary: "LGTM" },
		});
		assert.equal(state.reviewVerified, true);
		return state;
	};

	for (const nonTestSpecPath of [
		"specs/api/v1.ts",
		"spec/models/user.rb",
		"src/api/openapi_spec.ts",
		"src/api/openapi_spec.json",
	]) {
		const state = setupVerified();
		recordFileMutation(state, cfg, nonTestSpecPath, 5, 140);
		assert.equal(state.reviewVerified, false, `${nonTestSpecPath} must invalidate reviewVerified`);
		assert.ok(evaluateCompletionGate(state, cfg).pending.includes("code-review"));
	}

	for (const testOnlyPath of [
		"tests/api.test.ts",
		"specs/api/v1.spec.ts",
		"spec/models/user_spec.rb",
		"models/user_spec.rb",
	]) {
		const state = setupVerified();
		recordFileMutation(state, cfg, testOnlyPath, 5, 140);
		assert.equal(state.reviewVerified, true, `${testOnlyPath} must preserve reviewVerified`);
		assert.equal(state.testsVerified, false);
	}
});

test("RB-2 (AC-2 & AC-3): evaluateCompletionGate omits orchestrator_record_review when !canSelfReview and keeps both when canSelfReview", () => {
	const cfg = enforceConfig();

	// AC-2a: > selfReviewMaxFiles (4 files > 3) -> !canSelfReview -> no orchestrator_record_review, instructs reviewer
	const manyFilesState = createDelegationState("implement", cfg);
	for (const file of ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]) {
		recordFileMutation(manyFilesState, cfg, file, 5, 100, undefined, { source: "child" });
	}
	const manyFilesGate = evaluateCompletionGate(manyFilesState, cfg);
	assert.ok(manyFilesGate.pending.includes("code-review"));
	assert.doesNotMatch(manyFilesGate.reason, /orchestrator_record_review/);
	assert.match(manyFilesGate.reason, /subagent\(\{\s*role:\s*"reviewer"/);

	// AC-2b: > selfReviewMaxLines (200 lines > 150) -> !canSelfReview -> no orchestrator_record_review, instructs reviewer
	const manyLinesState = createDelegationState("implement", cfg);
	recordFileMutation(manyLinesState, cfg, "src/big.ts", 200, 100, undefined, { source: "child" });
	const manyLinesGate = evaluateCompletionGate(manyLinesState, cfg);
	assert.ok(manyLinesGate.pending.includes("code-review"));
	assert.doesNotMatch(manyLinesGate.reason, /orchestrator_record_review/);
	assert.match(manyLinesGate.reason, /subagent\(\{\s*role:\s*"reviewer"/);

	// AC-3: canSelfReview === true (3 files, 30 lines, child-edited, non-security) -> offers both orchestrator_record_review and reviewer
	const smallState = createDelegationState("implement", cfg);
	for (const file of ["src/a.ts", "src/b.ts", "src/c.ts"]) {
		recordFileMutation(smallState, cfg, file, 10, 100, undefined, { source: "child" });
	}
	const smallGate = evaluateCompletionGate(smallState, cfg);
	assert.ok(smallGate.pending.includes("code-review"));
	assert.match(smallGate.reason, /orchestrator_record_review/);
	assert.match(smallGate.reason, /subagent\(\{\s*role:\s*"reviewer"/);
});

test("RB-3 (AC-4): reviewer is allowed at dirtyReviewFiles=0 for explicit PR/commit/diff reviews and blocked for generic recon with explore + cwd hint", () => {
	const cfg = enforceConfig();
	const cleanState = createDelegationState("implement", cfg);

	// Allowed at dirtyReviewFiles=0: explicit PR URL, PR #40, commit SHA (plain or backticked), git diff, gh pr, revision range
	for (const task of [
		"Review https://github.com/example/repo/pull/40 for regressions",
		"Review PR #40",
		"Perform a concise review commit 97bf27d",
		"Review commit `092b5bc`",
		"Review origin/dev..HEAD",
		"Review git diff HEAD~1..HEAD",
		"Review pull request changes",
		"Run gh pr diff 40 and review",
	]) {
		const callRes = evaluateSubagentCall(cleanState, cfg, { role: "reviewer", task });
		assert.equal(callRes.allowed, true, `evaluateSubagentCall should allow: ${task}`);
		const dupRes = evaluateReviewDuplication(cleanState, cfg, { role: "reviewer", task });
		assert.equal(dupRes.allowed, true, `evaluateReviewDuplication should allow: ${task}`);
	}

	// Blocked at dirtyReviewFiles=0: generic reconnaissance and relative paths like ../foo
	for (const task of ["explore how auth works", "find all callers of foo", "inspect ../foo"]) {
		const dupRes = evaluateReviewDuplication(cleanState, cfg, { role: "reviewer", task });
		assert.equal(dupRes.allowed, false, `evaluateReviewDuplication should block: ${task}`);
		assert.equal(dupRes.kind, "no-dirty-review-files");
		assert.match(dupRes.reason ?? "", /explore/i);
		assert.match(dupRes.reason ?? "", /\bcwd\b/i);
	}
});

test("RB-4 (AC-5 & AC-6): evaluateSubagentCall blocks oracle diff/commit reviews while code-review is pending, but allows architecture/debug/stall or non-pending calls", () => {
	const cfg = enforceConfig();

	// Pending non-security code-review
	const pendingState = createDelegationState("implement", cfg);
	recordFileMutation(pendingState, cfg, "src/app.ts", 90, 100, undefined, { source: "child" });
	assert.equal(pendingState.reviewRequired, true);
	assert.equal(pendingState.reviewVerified, false);

	// AC-5a: blocked for diff/commit/PR review tasks, naming "reviewer"
	for (const task of [
		"Perform a concise final review of commit 97bf27d",
		"Review the diff before settling",
		"Give me a review of the diff",
		"Start reviewing these changes",
		"Do a code review of src/app.ts",
		"PR review for these changes",
		"Diff review of recent edits",
	]) {
		const res = evaluateSubagentCall(pendingState, cfg, { role: "oracle", task });
		assert.equal(res.allowed, false, `oracle should be blocked for: ${task}`);
		assert.match(res.reason ?? "", /\breviewer\b/);
		assert.match(res.reason ?? "", /code-review/i);
	}

	// AC-5b: security-sensitive pending diff names "security-reviewer"
	const secPendingState = createDelegationState("security", cfg);
	recordFileMutation(secPendingState, cfg, "src/auth.ts", 20, 100, undefined, { source: "child" });
	const secRes = evaluateSubagentCall(secPendingState, cfg, {
		role: "oracle",
		task: "Perform a final review of the diff",
	});
	assert.equal(secRes.allowed, false);
	assert.match(secRes.reason ?? "", /\bsecurity-reviewer\b/);
	assert.match(secRes.reason ?? "", /code-review/i);

	// AC-6a: allowed for architecture, debugging, risk/failure diagnosis (including git diff), or stall-escalation tasks even while code-review is pending
	for (const task of [
		"Diagnose why the coder stalled after 2 steers",
		"Evaluate the architectural tradeoff between streaming and buffering",
		"Debug the root cause of the failing integration test",
		"Investigate the design of the token cache",
		"Review the architecture of the new plugin",
		"Inspect git diff to diagnose why the test is failing",
		"Check git diff for any regression risk in the retry loop",
	]) {
		const res = evaluateSubagentCall(pendingState, cfg, { role: "oracle", task });
		assert.equal(res.allowed, true, `oracle should be allowed for: ${task}`);
	}

	// AC-6b: allowed when code-review is NOT pending (clean state or already verified)
	const cleanState = createDelegationState("implement", cfg);
	assert.equal(
		evaluateSubagentCall(cleanState, cfg, {
			role: "oracle",
			task: "Perform a concise final review of commit 97bf27d",
		}).allowed,
		true,
	);
	const verifiedState = createDelegationState("implement", cfg);
	recordFileMutation(verifiedState, cfg, "src/app.ts", 90, 100, undefined, { source: "child" });
	verifiedState.reviewVerified = true;
	assert.equal(
		evaluateSubagentCall(verifiedState, cfg, {
			role: "oracle",
			task: "Review the diff",
		}).allowed,
		true,
	);
});

test("Ticket 01 (RB-1 / AC-1 & AC-2): artifact exclusion ignores build/cache/lockfiles in recordFileMutation and recordFileMutations while keeping package.json and tsconfig.json tracked", () => {
	const cfg = enforceConfig();
	const state = createDelegationState("implement", cfg);
	state.testsVerified = true;
	state.reviewVerified = true;
	state.lastReviewEditAt = 500;

	const excludedPaths = [
		"dist/index.js",
		"dist/types/index.d.ts",
		"packages/web/dist/app.ts",
		"build/bundle.js",
		".next/server/app.js",
		"out/main.js",
		"coverage/lcov.info",
		"coverage/coverage-final.json",
		"node_modules/.vite/vitest/results.json",
		"node_modules/pkg/index.js",
		".vite/deps/chunk.js",
		".cache/babel/foo.json",
		"tsconfig.tsbuildinfo",
		"packages/app/tsconfig.app.tsbuildinfo",
		"package-lock.json",
		"pnpm-lock.yaml",
		"yarn.lock",
	];

	for (const p of excludedPaths) {
		assert.equal(isIgnoredArtifactPath(p, cfg), true, `expected ${p} to be ignored`);
		recordFileMutation(state, cfg, p, 40, 1000);
	}
	recordFileMutations(
		state,
		cfg,
		excludedPaths.map((p) => ({ filePath: p, changedLines: 40, at: 1100 })),
	);

	assert.equal(state.testsRequired, false);
	assert.equal(state.reviewRequired, false);
	assert.equal(state.testsVerified, true);
	assert.equal(state.reviewVerified, true);
	assert.equal(state.lastReviewEditAt, 500);
	assert.equal(state.dirtyReviewFiles.size, 0);
	assert.equal(state.dirtyReviewLines, 0);
	assert.equal(state.dirtyTestCwds.size, 0);
	assert.equal(state.mutatedFilesThisTurn, false);

	// Non-excluded files with similar substrings (e.g. src/distribution.ts) and reviewable config JSON remain tracked
	assert.equal(isIgnoredArtifactPath("package.json", cfg), false);
	assert.equal(isIgnoredArtifactPath("tsconfig.json", cfg), false);
	assert.equal(isIgnoredArtifactPath("src/distribution.ts", cfg), false);

	recordFileMutation(state, cfg, "package.json", 45, 1200);
	recordFileMutation(state, cfg, "tsconfig.json", 45, 1300);

	assert.equal(state.dirtyReviewFiles.size, 2);
	assert.equal(state.dirtyReviewLines, 90);
	assert.equal(state.reviewRequired, true);
	assert.equal(state.reviewVerified, false);
	assert.equal(state.lastReviewEditAt, 1300);
	assert.equal(state.mutatedFilesThisTurn, true);
});

test("Ticket 01 (RB-1): custom ignoredArtifactPatterns config overrides defaults and validates entries", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "delegation-ignored-artifacts-"));
	try {
		await mkdir(path.join(root, ".pi"), { recursive: true });
		await writeFile(
			path.join(root, ".pi", "orchestrator.json"),
			JSON.stringify({
				delegation: {
					mode: "enforce",
					ignoredArtifactPatterns: ["public/metering-results.json", "generated/", "*.gen.ts"],
				},
			}),
		);
		const read = readDelegationConfig(root, { trusted: true });
		assert.equal(read.warnings.length, 0);
		assert.deepEqual(read.config.ignoredArtifactPatterns, [
			"public/metering-results.json",
			"generated/",
			"*.gen.ts",
		]);

		assert.equal(isIgnoredArtifactPath("public/metering-results.json", read.config, root), true);
		assert.equal(isIgnoredArtifactPath("generated/schema.ts", read.config, root), true);
		assert.equal(isIgnoredArtifactPath("src/api.gen.ts", read.config, root), true);
		assert.equal(isIgnoredArtifactPath("src/app.ts", read.config, root), false);
		// Overridden default list no longer excludes dist/ when omitted
		assert.equal(isIgnoredArtifactPath("dist/app.js", read.config, root), false);

		const state = createDelegationState("implement", read.config);
		recordFileMutation(state, read.config, "public/metering-results.json", 120, 1000, root);
		recordFileMutation(state, read.config, "generated/schema.ts", 120, 1001, root);
		recordFileMutation(state, read.config, "src/api.gen.ts", 120, 1002, root);
		assert.equal(state.dirtyReviewFiles.size, 0);
		assert.equal(state.reviewRequired, false);
		assert.equal(state.testsRequired, false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("Ticket 02 (RB-3 / AC-5): repeated edits to the same file deduplicate dirtyReviewLines and evaluate thresholds on deduplicated delta", () => {
	const cfg = enforceConfig({
		reviewThresholdFiles: 3,
		reviewThresholdLines: 80,
		selfReviewMaxFiles: 3,
		selfReviewMaxLines: 150,
	});
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature", cfg));

	// Edit the same 20-line file 5 times in succession (via child settlement and parent mutation)
	for (let i = 0; i < 5; i++) {
		recordFileMutation(state, cfg, "src/feature.ts", 20, 100 + i * 10, undefined, { source: "child" });
	}
	assert.equal(state.dirtyReviewFiles.size, 1);
	assert.equal(state.dirtyReviewLines, 20);
	assert.equal(state.reviewRequired, false, "20 deduplicated lines should not trip 80-line reviewThresholdLines");

	// Editing a 50-line file 4 times stays at 50 lines (within selfReviewMaxLines=150, not 200)
	const selfReviewState = createDelegationState();
	resetTurnState(selfReviewState, classifyTurn("Implement helper", cfg));
	for (let i = 0; i < 4; i++) {
		recordFileMutation(selfReviewState, cfg, "src/helper.ts", 50, 200 + i * 10, undefined, { source: "child" });
	}
	assert.equal(selfReviewState.dirtyReviewFiles.size, 1);
	assert.equal(selfReviewState.dirtyReviewLines, 50);
	recordReviewInspection(selfReviewState, 250);
	const reviewRes = recordMainModelReview(
		selfReviewState,
		{ verdict: "pass", scope: "src/helper.ts", summary: "Clean helper" },
		260,
		cfg,
	);
	assert.equal(reviewRes.ok, true, `expected self-review to pass on deduplicated 50 lines: ${reviewRes.error}`);

	// Multiple distinct files sum their latest per-file deltas and trigger gate when exceeding threshold
	recordFileMutation(state, cfg, "src/other.ts", 65, 300, undefined, { source: "child" });
	assert.equal(state.dirtyReviewFiles.size, 2);
	assert.equal(state.dirtyReviewLines, 85);
	assert.equal(state.reviewRequired, true);
	const gate = evaluateCompletionGate(state, cfg);
	assert.ok(gate.pending.includes("code-review"));
	assert.match(gate.reason, /2 file\(s\), 85 changed line\(s\)/);
});

test("Ticket 02 (RB-3 / AC-5): passing review rebases dirty delta so subsequent edits report only post-review files and lines", () => {
	const cfg = enforceConfig({
		reviewThresholdFiles: 3,
		reviewThresholdLines: 80,
		selfReviewMaxFiles: 2,
		selfReviewMaxLines: 50,
	});
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature", cfg));

	// Pre-review edits: 3 files totaling 120 lines (exceeds selfReviewMaxFiles=2 and selfReviewMaxLines=50)
	recordFileMutation(state, cfg, "src/a.ts", 50, 100, undefined, { source: "child" });
	recordFileMutation(state, cfg, "src/b.ts", 40, 110, undefined, { source: "child" });
	recordFileMutation(state, cfg, "src/c.ts", 30, 120, undefined, { source: "child" });
	recordPassedCommand(state, cfg, "npm test", 125);
	assert.equal(state.dirtyReviewFiles.size, 3);
	assert.equal(state.dirtyReviewLines, 120);
	assert.equal(state.reviewRequired, true);

	// Independent reviewer passes -> reviewVerified flips to true and delta rebases
	recordChildSettled(state, cfg, {
		runId: "rev-pass-1",
		status: "completed",
		role: "reviewer",
		startedAt: 130,
		finishedAt: 140,
		report: { status: "ok", summary: "All good" },
	});
	assert.equal(state.reviewVerified, true);
	assert.equal(state.dirtyReviewFiles.size, 0);
	assert.equal(state.dirtyReviewLines, 0);

	// Subsequent edit to 1 new 10-line file reports only 1 file and 10 lines (not 4 files / 130 lines)
	recordFileMutation(state, cfg, "src/d.ts", 10, 150, undefined, { source: "child" });
	assert.equal(state.reviewVerified, false);
	assert.equal(state.dirtyReviewFiles.size, 1);
	assert.equal(state.dirtyReviewLines, 10);

	const gate = evaluateCompletionGate(state, cfg);
	assert.ok(gate.pending.includes("code-review"));
	assert.match(gate.reason, /1 file\(s\), 10 changed line\(s\)/);

	// Self-review thresholds evaluate against the rebased 1 file / 10 lines (<= 2 files, <= 50 lines)
	recordReviewInspection(state, 155);
	const mainReview = recordMainModelReview(
		state,
		{ verdict: "pass", scope: "src/d.ts", summary: "Verified small follow-up" },
		160,
		cfg,
	);
	assert.equal(mainReview.ok, true, `expected self-review on rebased 1 file / 10 lines to succeed: ${mainReview.error}`);
	assert.equal(state.reviewVerified, true);
	assert.equal(state.dirtyReviewFiles.size, 0);
	assert.equal(state.dirtyReviewLines, 0);

	// Failed main-model review must NOT rebase dirty delta
	recordFileMutation(state, cfg, "src/e.ts", 15, 170, undefined, { source: "child" });
	recordReviewInspection(state, 175);
	const failReview = recordMainModelReview(
		state,
		{ verdict: "fail", scope: "src/e.ts", summary: "Needs fix" },
		180,
		cfg,
	);
	assert.equal(failReview.ok, true);
	assert.equal(state.reviewVerified, false);
	assert.equal(state.dirtyReviewFiles.size, 1);
	assert.equal(state.dirtyReviewLines, 15);
});

test("Ticket 03 (RB-2 / AC-3): reviewer PASS with concurrent excluded dist/ build clears blocking findings and passes gate", () => {
	const cfg = enforceConfig();
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature", cfg));

	recordFileMutation(state, cfg, "src/feature.ts", 90, 100, undefined, { source: "child" });
	recordPassedCommand(state, cfg, "npm test", 110);

	// Reviewer 1 settles blocked with findings
	recordChildSettled(state, cfg, {
		runId: "rev-1",
		status: "completed",
		role: "reviewer",
		startedAt: 120,
		finishedAt: 130,
		report: { status: "blocked", summary: "Fix null check in src/feature.ts", unresolved: ["Null check missing"] },
	});
	assert.equal(state.reviewFindingsBlocking, true);
	assert.match(state.lastReviewFindingsSummary ?? "", /Null check missing/);
	assert.equal(state.reviewVerified, false);

	// Coder fixes src/feature.ts
	recordFileMutation(state, cfg, "src/feature.ts", 10, 140, undefined, { source: "child" });
	recordPassedCommand(state, cfg, "npm test", 145);

	// Reviewer 2 starts at 150; concurrent excluded build writes dist/ at 155; Reviewer 2 settles ok at 160
	recordFileMutation(state, cfg, "dist/bundle.js", 500, 155, undefined, { source: "child" });
	recordFileMutation(state, cfg, "dist/metering-results.json", 120, 156, undefined, { source: "child" });
	recordChildSettled(state, cfg, {
		runId: "rev-2",
		status: "completed",
		role: "reviewer",
		startedAt: 150,
		finishedAt: 160,
		report: {
			status: "ok",
			summary: "Null check verified",
			unresolved: [],
			findings: [
				{ summary: "Null check missing", disposition: "fixed", supportingEvidence: "null check verified in src/feature.ts" },
			],
		},
	});

	assert.equal(state.reviewFindingsBlocking, false);
	assert.equal(state.lastReviewFindingsSummary, undefined);
	assert.equal(state.reviewVerified, true);
	const gate = evaluateCompletionGate(state, cfg);
	assert.deepEqual(gate.pending, []);
	assert.equal(gate.reason, "");
});

test("Ticket 03 (RB-2 / AC-4): reviewer PASS with post-start source edit clears prior blocking findings and surfaces post-start file", () => {
	const cfg = enforceConfig({
		reviewThresholdFiles: 3,
		reviewThresholdLines: 80,
		selfReviewMaxFiles: 3,
		selfReviewMaxLines: 150,
	});
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature", cfg));

	recordFileMutation(state, cfg, "src/feature.ts", 90, 100, undefined, { source: "child" });
	recordPassedCommand(state, cfg, "npm test", 110);

	// Reviewer 1 settles blocked with findings
	recordChildSettled(state, cfg, {
		runId: "rev-1",
		status: "completed",
		role: "reviewer",
		startedAt: 120,
		finishedAt: 130,
		report: { status: "blocked", summary: "Fix null check in src/feature.ts", unresolved: ["Null check missing"] },
	});
	assert.equal(state.reviewFindingsBlocking, true);
	assert.match(state.lastReviewFindingsSummary ?? "", /Null check missing/);

	// Coder fixes src/feature.ts at 140
	recordFileMutation(state, cfg, "src/feature.ts", 10, 140, undefined, { source: "child" });
	recordPassedCommand(state, cfg, "npm test", 145);

	// Reviewer 2 starts at 150; a real source file src/foo.ts is edited at 155 (after startedAt=150)
	recordFileMutation(state, cfg, "src/foo.ts", 12, 155, undefined, { source: "child" });
	recordPassedCommand(state, cfg, "npm test", 158);

	// Reviewer 2 settles ok at 160
	recordChildSettled(state, cfg, {
		runId: "rev-2",
		status: "completed",
		role: "reviewer",
		startedAt: 150,
		finishedAt: 160,
		report: {
			status: "ok",
			summary: "Null check verified",
			unresolved: [],
			findings: [
				{ summary: "Null check missing", disposition: "fixed", supportingEvidence: "null check verified in src/feature.ts" },
			],
		},
	});

	assert.equal(state.reviewFindingsBlocking, false);
	assert.equal(state.lastReviewFindingsSummary, undefined);
	assert.equal(state.reviewVerified, false);

	// Only post-start edited file (src/foo.ts) should remain in dirtyReviewFiles / postReviewDirtyFiles
	assert.deepEqual(Array.from(state.dirtyReviewFiles), ["src/foo.ts"]);
	assert.deepEqual(Array.from(state.postReviewDirtyFiles), ["src/foo.ts"]);
	assert.equal(state.dirtyReviewLines, 12);

	const gate = evaluateCompletionGate(state, cfg);
	assert.deepEqual(gate.pending, ["code-review"]);
	assert.match(gate.reason, /source edits occurred after reviewer started: src\/foo\.ts/);
	assert.doesNotMatch(gate.reason, /Null check missing/);

	// orchestrator_record_review is no longer blocked by Reviewer 1's stale findings
	recordReviewInspection(state, 165);
	const mainReview = recordMainModelReview(
		state,
		{ verdict: "pass", scope: "src/foo.ts", summary: "Verified post-start edit" },
		170,
		cfg,
	);
	assert.equal(mainReview.ok, true, `expected recordMainModelReview to succeed after prior findings cleared: ${mainReview.error}`);
	assert.equal(state.reviewVerified, true);
	assert.deepEqual(evaluateCompletionGate(state, cfg).pending, []);
});

test("Ticket 03 (RB-2): orchestrator_record_review remains blocked when no subsequent reviewer has settled ok", () => {
	const cfg = enforceConfig();
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature", cfg));

	recordFileMutation(state, cfg, "src/feature.ts", 20, 100, undefined, { source: "child" });
	recordPassedCommand(state, cfg, "npm test", 110);

	// Reviewer 1 settles blocked
	recordChildSettled(state, cfg, {
		runId: "rev-1",
		status: "completed",
		role: "reviewer",
		startedAt: 120,
		finishedAt: 130,
		report: { status: "blocked", summary: "Unhandled error", unresolved: ["Unhandled error in feature.ts"] },
	});
	assert.equal(state.reviewFindingsBlocking, true);

	// Coder edits fix, but no Reviewer 2 runs
	recordFileMutation(state, cfg, "src/feature.ts", 5, 140, undefined, { source: "child" });
	recordReviewInspection(state, 145);

	const res = recordMainModelReview(
		state,
		{ verdict: "pass", scope: "src/feature.ts", summary: "Attempted self-clear" },
		150,
		cfg,
	);
	assert.equal(res.ok, false);
	assert.match(res.error ?? "", /cannot clear blocking findings from an independent reviewer/);
	assert.equal(state.reviewFindingsBlocking, true);
});

test("Ticket 04 (RB-4 / AC-6): isVerifyCommand and recordPassedCommand accept compound && chains with a valid verify stage while rejecting ||, ;, $(...), and output redirection", () => {
	const cfg = DEFAULT_DELEGATION_CONFIG;

	// Accepted compound && chains with at least one valid verify stage
	assert.equal(isVerifyCommand("npm test && curl -sf http://127.0.0.1:5175/", cfg), true);
	assert.equal(isVerifyCommand("git status && node --test foo.test.ts", cfg), true);
	assert.equal(isVerifyCommand("cd packages/app && npm test && echo ok", cfg), true);
	assert.equal(isVerifyCommand("npm test && npm run build", cfg), true);

	// Rejected chains: ||, ;, $(...), backticks, background &, output redirection
	assert.equal(isVerifyCommand("npm test || true", cfg), false);
	assert.equal(isVerifyCommand("npm test; echo ok", cfg), false);
	assert.equal(isVerifyCommand("npm test && $(echo ok)", cfg), false);
	assert.equal(isVerifyCommand('npm test && echo "$(date)"', cfg), false);
	assert.equal(isVerifyCommand("npm test && echo `date`", cfg), false);
	assert.equal(isVerifyCommand("npm test > out.txt && curl -sf http://127.0.0.1:5175/", cfg), false);
	assert.equal(isVerifyCommand("npm test && echo bad > src/app.ts", cfg), false);
	assert.equal(isVerifyCommand("pytest | echo ok && curl -sf http://127.0.0.1:5175/", cfg), false);
	assert.equal(isVerifyCommand("ruff check --fix src/ && curl -sf http://127.0.0.1:5175/", cfg), false);

	// recordPassedCommand flips testsVerified on valid compound && command
	const state1 = createDelegationState();
	resetTurnState(state1, classifyTurn("Implement", cfg));
	recordFileMutation(state1, cfg, "src/app.ts", 5, 100);
	assert.equal(state1.testsRequired, true);
	assert.equal(state1.testsVerified, false);
	assert.equal(recordPassedCommand(state1, cfg, "npm test && curl -sf http://127.0.0.1:5175/", 110), true);
	assert.equal(state1.testsVerified, true);

	// recordPassedCommand rejects || and ;
	const state2 = createDelegationState();
	resetTurnState(state2, classifyTurn("Implement", cfg));
	recordFileMutation(state2, cfg, "src/app.ts", 5, 100);
	assert.equal(recordPassedCommand(state2, cfg, "npm test || true", 110), false);
	assert.equal(recordPassedCommand(state2, cfg, "npm test; echo ok", 110), false);
	assert.equal(state2.testsVerified, false);
});

test("Review fix 1: large edit followed by 1-line edit to same file preserves max dirtyReviewLines and still rejects self-review", () => {
	const cfg = enforceConfig({
		selfReviewMaxFiles: 3,
		selfReviewMaxLines: 150,
	});
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement", cfg));

	recordFileMutation(state, cfg, "src/big.ts", 400, 100, undefined, { source: "child" });
	assert.equal(state.dirtyReviewLines, 400);

	recordFileMutation(state, cfg, "src/big.ts", 1, 110, undefined, { source: "child" });
	assert.equal(state.dirtyReviewLines, 400);

	recordReviewInspection(state, 115);
	const res = recordMainModelReview(
		state,
		{ verdict: "pass", scope: "src/big.ts", summary: "Attempted self-review after 1-line follow-up" },
		120,
		cfg,
	);
	assert.equal(res.ok, false);
	assert.match(res.error ?? "", /limited to <= 150 changed line\(s\) \(got 400\)/);

	// Repeated equal-size edits to the same file still deduplicate rather than summing
	const state2 = createDelegationState();
	resetTurnState(state2, classifyTurn("Implement", cfg));
	for (let i = 0; i < 5; i++) {
		recordFileMutation(state2, cfg, "src/small.ts", 20, 200 + i, undefined, { source: "child" });
	}
	assert.equal(state2.dirtyReviewLines, 20);
});

test("Review fix 2: parallel reviewer blocked after sibling reviewer ok still blocks completion gate", () => {
	const cfg = enforceConfig();
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature", cfg));

	recordFileMutation(state, cfg, "src/db.ts", 40, 1000, undefined, { source: "child" });
	recordPassedCommand(state, cfg, "npm test", 1100);

	// Reviewer A and Reviewer B both start in parallel at t=2000; A settles ok first
	recordChildSettled(state, cfg, {
		runId: "rev-a",
		status: "completed",
		role: "reviewer",
		startedAt: 2000,
		finishedAt: 2100,
		report: { status: "ok", summary: "Looks good", unresolved: [] },
	});
	assert.equal(state.reviewVerified, true);
	assert.equal(state.dirtyReviewFiles.size, 0);

	// Reviewer B settles blocked at t=2200
	recordChildSettled(state, cfg, {
		runId: "rev-b",
		status: "completed",
		role: "reviewer",
		startedAt: 2000,
		finishedAt: 2200,
		report: { status: "blocked", summary: "sql injection", unresolved: ["sql injection"] },
	});

	assert.equal(state.reviewVerified, false);
	assert.equal(state.reviewFindingsBlocking, true);
	assert.match(state.lastReviewFindingsSummary ?? "", /sql injection/);
	assert.deepEqual(Array.from(state.dirtyReviewFiles), ["src/db.ts"]);
	const gate = evaluateCompletionGate(state, cfg);
	assert.ok(gate.pending.includes("code-review"), `expected code-review pending, got: ${JSON.stringify(gate)}`);
});

test("Review fix 3: selfReviewBlockedPatterns and nested src/build/ or src/out/ are never ignored as artifacts while root build/out/dist/node_modules/lockfiles are ignored", () => {
	const cfg = enforceConfig();
	const cwd = "/repo";

	// Security-sensitive path and nested source directories must NOT be ignored
	assert.equal(isIgnoredArtifactPath(".github/workflows/build/deploy.yml", cfg, cwd), false);
	assert.equal(isIgnoredArtifactPath("src/build/index.ts", cfg, cwd), false);
	assert.equal(isIgnoredArtifactPath("src/out/handler.ts", cfg, cwd), false);

	// Root build/out and standard artifacts MUST remain ignored
	assert.equal(isIgnoredArtifactPath("build/bundle.js", cfg, cwd), true);
	assert.equal(isIgnoredArtifactPath("out/app.js", cfg, cwd), true);
	assert.equal(isIgnoredArtifactPath("dist/index.js", cfg, cwd), true);
	assert.equal(isIgnoredArtifactPath("node_modules/.vite/vitest/results.json", cfg, cwd), true);
	assert.equal(isIgnoredArtifactPath("package-lock.json", cfg, cwd), true);

	// Verify recordFileMutation tracks the non-ignored paths and ignores the artifact paths
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement", cfg));
	recordFileMutation(state, cfg, ".github/workflows/build/deploy.yml", 10, 100, cwd, { source: "child" });
	recordFileMutation(state, cfg, "src/build/index.ts", 10, 101, cwd, { source: "child" });
	recordFileMutation(state, cfg, "src/out/handler.ts", 10, 102, cwd, { source: "child" });
	recordFileMutation(state, cfg, "build/bundle.js", 500, 103, cwd, { source: "child" });
	recordFileMutation(state, cfg, "out/app.js", 500, 104, cwd, { source: "child" });
	recordFileMutation(state, cfg, "dist/index.js", 500, 105, cwd, { source: "child" });
	recordFileMutation(state, cfg, "node_modules/.vite/vitest/results.json", 500, 106, cwd, { source: "child" });
	recordFileMutation(state, cfg, "package-lock.json", 500, 107, cwd, { source: "child" });

	assert.equal(state.dirtyReviewFiles.size, 3);
	assert.equal(state.dirtyReviewLines, 30);
	assert.equal(state.testsRequired, true);
	assert.equal(state.reviewRequired, true);
});

test("Review fix: parallel reviewer ok after sibling reviewer blocked does not clear blocking findings, until post-fix re-review ok", () => {
	const cfg = enforceConfig();
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature", cfg));

	recordFileMutation(state, cfg, "src/db.ts", 40, 1000, undefined, { source: "child" });
	recordPassedCommand(state, cfg, "npm test", 1100);

	// 1. Parallel sibling A and B both start at t=2000; A settles blocked first at t=2500
	recordChildSettled(state, cfg, {
		runId: "rev-a",
		status: "completed",
		role: "reviewer",
		startedAt: 2000,
		finishedAt: 2500,
		report: { status: "blocked", summary: "sql injection", unresolved: ["sql injection"] },
	});
	assert.equal(state.reviewFindingsBlocking, true);
	assert.equal(state.reviewVerified, false);
	assert.match(state.lastReviewFindingsSummary ?? "", /sql injection/);

	// Sibling B (started at t=2000, BEFORE A settled at 2500) settles ok second at t=2600
	recordChildSettled(state, cfg, {
		runId: "rev-b",
		status: "completed",
		role: "reviewer",
		startedAt: 2000,
		finishedAt: 2600,
		report: { status: "ok", summary: "Looks good", unresolved: [] },
	});
	assert.equal(state.reviewFindingsBlocking, true);
	assert.equal(state.reviewVerified, false);
	assert.match(state.lastReviewFindingsSummary ?? "", /sql injection/);
	const gateAfterSiblingOk = evaluateCompletionGate(state, cfg);
	assert.ok(
		gateAfterSiblingOk.pending.includes("code-review"),
		`expected code-review pending, got: ${JSON.stringify(gateAfterSiblingOk)}`,
	);

	// 2. Subsequent post-fix re-reviewer (startedAt=3000 >= 2500) settles ok -> clears blocking findings
	recordChildSettled(state, cfg, {
		runId: "rev-c",
		status: "completed",
		role: "reviewer",
		startedAt: 3000,
		finishedAt: 3100,
		report: {
			status: "ok",
			summary: "Fix verified",
			unresolved: [],
			findings: [
				{ summary: "sql injection", disposition: "fixed", supportingEvidence: "parameterized query added; regression test passes" },
			],
		},
	});
	assert.equal(state.reviewFindingsBlocking, false);
	assert.equal(state.reviewVerified, true);
	assert.equal(state.lastReviewFindingsSummary, undefined);
	const gateAfterReReview = evaluateCompletionGate(state, cfg);
	assert.deepEqual(gateAfterReReview.pending, []);
});

test("Ticket 01 (RB-2 / RB-3): evaluateReviewDuplication scopes review-in-flight per cwd while failing closed on untagged legacy entries", () => {
	const cfg: DelegationConfig = { ...DEFAULT_DELEGATION_CONFIG, mode: "enforce" };
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("Implement feature", cfg));
	recordFileMutation(state, cfg, "/repo-a/src/a.ts", 80, 10, "/repo-a", { source: "child" });

	// 1. Live review in /repo-a allows launching reviewer in /repo-b, but blocks /repo-a
	recordRunStarted(state, {
		runId: "rev-a",
		status: "running",
		role: "reviewer",
		cwd: "/repo-a",
		at: 20,
	});
	const allowRepoB = evaluateReviewDuplication(
		state,
		cfg,
		{ role: "reviewer", cwd: "/repo-b", task: "Review repo B" },
		{ defaultCwd: "/repo-a" },
	);
	assert.equal(allowRepoB.allowed, true);

	const blockRepoA = evaluateReviewDuplication(
		state,
		cfg,
		{ role: "reviewer", cwd: "/repo-a", task: "Duplicate review repo A" },
		{ defaultCwd: "/repo-a" },
	);
	assert.equal(blockRepoA.allowed, false);
	assert.equal(blockRepoA.kind, "review-in-flight");

	const blockDefaultRepoA = evaluateReviewDuplication(
		state,
		cfg,
		{ role: "reviewer", task: "Duplicate review default cwd" },
		{ defaultCwd: "/repo-a" },
	);
	assert.equal(blockDefaultRepoA.allowed, false);
	assert.equal(blockDefaultRepoA.kind, "review-in-flight");

	// Settling rev-a clears /repo-a in-flight lock
	recordChildSettled(state, cfg, {
		runId: "rev-a",
		status: "failed",
		role: "reviewer",
		cwd: "/repo-a",
		startedAt: 20,
		finishedAt: 30,
	});
	assert.equal(
		evaluateReviewDuplication(
			state,
			cfg,
			{ role: "reviewer", cwd: "/repo-a", task: "Retry repo A" },
			{ defaultCwd: "/repo-a" },
		).allowed,
		true,
	);

	// 2. recordRunsSnapshot populates cwdKey for live review runs and clears on removal
	recordRunsSnapshot(state, {
		runs: [{ runId: "snap-a", status: "running", role: "reviewer", cwd: "/repo-a" }],
		at: 40,
	});
	assert.equal(
		evaluateReviewDuplication(
			state,
			cfg,
			{ role: "reviewer", cwd: "/repo-b", task: "Review repo B during snapshot" },
			{ defaultCwd: "/repo-a" },
		).allowed,
		true,
	);
	const blockSnapA = evaluateReviewDuplication(
		state,
		cfg,
		{ role: "reviewer", cwd: "/repo-a", task: "Dup during snapshot" },
		{ defaultCwd: "/repo-a" },
	);
	assert.equal(blockSnapA.allowed, false);
	assert.equal(blockSnapA.kind, "review-in-flight");

	recordRunsSnapshot(state, {
		runs: [],
		knownRuns: [{ runId: "snap-a", role: "reviewer" }],
		at: 50,
	});
	assert.equal(
		evaluateReviewDuplication(
			state,
			cfg,
			{ role: "reviewer", cwd: "/repo-a", task: "After snapshot clear" },
			{ defaultCwd: "/repo-a" },
		).allowed,
		true,
	);

	// 3. Fail-closed fallback: untagged legacy live/pending entries block defaultCwd requests
	state.liveReviewRuns.set("legacy-live", "reviewer");
	const legacyLiveBlock = evaluateReviewDuplication(
		state,
		cfg,
		{ role: "reviewer", task: "Review default" },
		{ defaultCwd: "/repo-a" },
	);
	assert.equal(legacyLiveBlock.allowed, false);
	assert.equal(legacyLiveBlock.kind, "review-in-flight");
	assert.equal(
		evaluateReviewDuplication(
			state,
			cfg,
			{ role: "reviewer", cwd: "/repo-b", task: "External repo B" },
			{ defaultCwd: "/repo-a" },
		).allowed,
		true,
	);
	state.liveReviewRuns.clear();

	state.pendingReviewDispatches.set("legacy-pending", "reviewer");
	const legacyPendingBlock = evaluateReviewDuplication(
		state,
		cfg,
		{ role: "reviewer", task: "Review default" },
		{ defaultCwd: "/repo-a" },
	);
	assert.equal(legacyPendingBlock.allowed, false);
	assert.equal(legacyPendingBlock.kind, "review-in-flight");
	state.pendingReviewDispatches.clear();

	// 4. Multi-cwd batch pending dispatch tracks both cwds until each starts, and settled fallback matches (role, cwdKey)
	recordPendingReviewDispatch(state, "tc-batch", "reviewer", ["/repo-a", "/repo-b"]);
	assert.equal(
		evaluateReviewDuplication(state, cfg, { role: "reviewer", cwd: "/repo-a", task: "Dup A" }, { defaultCwd: "/repo-a" }).allowed,
		false,
	);
	assert.equal(
		evaluateReviewDuplication(state, cfg, { role: "reviewer", cwd: "/repo-b", task: "Dup B" }, { defaultCwd: "/repo-a" }).allowed,
		false,
	);
	assert.equal(
		evaluateReviewDuplication(state, cfg, { role: "reviewer", cwd: "/repo-c", task: "Allow C" }, { defaultCwd: "/repo-a" }).allowed,
		true,
	);
	// Starting /repo-a moves /repo-a to liveReviewRuns while keeping /repo-b pending
	recordRunStarted(state, { runId: "rev-batch-a", status: "running", role: "reviewer", cwd: "/repo-a", at: 60 });
	assert.equal(state.pendingReviewDispatches.has("tc-batch"), true);
	assert.equal(
		evaluateReviewDuplication(state, cfg, { role: "reviewer", cwd: "/repo-b", task: "Dup B still pending" }, { defaultCwd: "/repo-a" }).allowed,
		false,
	);
	// Fallback settlement on /repo-b (without prior runStarted) clears remaining pending entry
	recordChildSettled(state, cfg, {
		runId: "rev-batch-b-unstarted",
		status: "failed",
		role: "reviewer",
		cwd: "/repo-b",
		startedAt: 61,
		finishedAt: 62,
	});
	assert.equal(state.pendingReviewDispatches.size, 0);
	recordChildSettled(state, cfg, {
		runId: "rev-batch-a",
		status: "failed",
		role: "reviewer",
		cwd: "/repo-a",
		startedAt: 60,
		finishedAt: 63,
	});
});

test("recordRunStarted and recordChildSettled role-only fallback skips tagged pending entries for other cwds while still matching untagged entries", () => {
	const cfg = enforceConfig();
	const state = createDelegationState();

	// Tagged pending dispatch for /repo-a
	recordPendingReviewDispatch(state, "tc-repo-a", "reviewer", ["/repo-a"]);

	// Starting a reviewer in /repo-b must NOT delete tc-repo-a
	recordRunStarted(state, {
		runId: "rev-repo-b",
		status: "running",
		role: "reviewer",
		cwd: "/repo-b",
		at: 10,
	});
	assert.equal(state.pendingReviewDispatches.has("tc-repo-a"), true);

	// Settling an unstarted reviewer in /repo-b must NOT delete tc-repo-a either
	recordChildSettled(state, cfg, {
		runId: "rev-repo-b-unstarted",
		status: "failed",
		role: "reviewer",
		cwd: "/repo-b",
		startedAt: 11,
		finishedAt: 12,
	});
	assert.equal(state.pendingReviewDispatches.has("tc-repo-a"), true);

	// An untagged legacy pending entry IS still matched by role-only fallback even when run has cwd
	state.pendingReviewDispatches.set("tc-untagged", "reviewer");
	recordRunStarted(state, {
		runId: "rev-repo-c",
		status: "running",
		role: "reviewer",
		cwd: "/repo-c",
		at: 13,
	});
	assert.equal(state.pendingReviewDispatches.has("tc-untagged"), false);
	assert.equal(state.pendingReviewDispatches.has("tc-repo-a"), true);
});





