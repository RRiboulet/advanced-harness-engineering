import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import orchestratorExtension from "../../orchestrator/index.ts";
import {
	DEFAULT_DELEGATION_CONFIG,
	DELEGATION_CONFIG_ENV,
	DELEGATION_ENV,
	classifyTurn,
	createDelegationState,
	evaluateSubagentCall,
	resetTurnState,
	type DelegationConfig,
	type RoleSpec,
} from "../../orchestrator/delegation.ts";
import { createFakeHost } from "./fake-pi.ts";

function selectionConfig(roles: Record<string, Partial<RoleSpec>>): DelegationConfig {
	const merged: Record<string, RoleSpec> = Object.create(null);
	for (const [name, base] of Object.entries(DEFAULT_DELEGATION_CONFIG.roles)) {
		merged[name] = base;
	}
	const cfg: DelegationConfig = {
		...DEFAULT_DELEGATION_CONFIG,
		mode: "enforce",
		roles: merged,
	};
	for (const [name, overrides] of Object.entries(roles)) {
		const base = merged[name] ?? { description: `fixture ${name}`, configuredByUser: true, enabled: true };
		merged[name] = { ...base, ...overrides, provider: overrides.provider ?? base.provider, model: overrides.model ?? base.model };
	}
	return cfg;
}

test("retro-07: explicit user model selection for reviewer is resolved for that request only", () => {
	const cfg = selectionConfig({
		reviewer: { provider: "xai", model: "grok-4.7", inheritModel: false, configuredByUser: true },
		coder: { provider: "example", model: "coding-model", inheritModel: false, configuredByUser: true },
	});
	const prompt = "use grok4.7 for reviewer for now";
	const classification = classifyTurn(prompt, cfg);
	assert.equal(classification.promptHasModelMention, true);
	assert.deepEqual(
		classification.userModelSelection && {
			role: classification.userModelSelection.role,
			provider: classification.userModelSelection.provider,
			model: classification.userModelSelection.model,
			status: classification.userModelSelection.status,
		},
		{ role: "reviewer", provider: "xai", model: "grok-4.7", status: "resolved" },
	);

	const state = createDelegationState();
	resetTurnState(state, classification);
	const explicit = {
		role: "reviewer",
		provider: "xai",
		model: "grok-4.7",
		task: "review the diff",
	};
	const allowed = evaluateSubagentCall(state, cfg, explicit);
	assert.equal(allowed.allowed, true, allowed.reason);
	assert.equal(explicit.provider, "xai");
	assert.equal(explicit.model, "grok-4.7");
	assert.deepEqual(cfg.roles.reviewer, { ...cfg.roles.reviewer, provider: "xai", model: "grok-4.7" });

	// Omitting provider/model still resolves the user's explicit reviewer choice.
	const implicit: Record<string, unknown> = { role: "reviewer", task: "review the diff" };
	const routed = evaluateSubagentCall(state, cfg, implicit);
	assert.equal(routed.allowed, true, routed.reason);
	assert.equal(routed.patches[0]?.provider, "xai");
	assert.equal(routed.patches[0]?.model, "grok-4.7");

	// An unrelated role cannot borrow the reviewer-scoped authorization.
	const coder = { role: "coder", provider: "xai", model: "grok-4.7", task: "edit" };
	const scoped = evaluateSubagentCall(state, cfg, coder);
	assert.equal(scoped.allowed, false);
	assert.match(scoped.reason ?? "", /reviewer/i);

	// A different model is not authorized by the user's selection (e.g. after a quota error).
	const fallback = { role: "reviewer", provider: "example", model: "coding-model", task: "review" };
	const refused = evaluateSubagentCall(state, cfg, fallback);
	assert.equal(refused.allowed, false);
	assert.match(refused.reason ?? "", /grok-4\.7|selected|quota/i);
});

test("retro-07: ambiguous aliases are refused and an agent-named model needs user authorization", () => {
	const ambiguous = selectionConfig({
		reviewer: { provider: "xai", model: "grok-4.7", inheritModel: false, configuredByUser: true },
		coder: { provider: "xai-alt", model: "grok-4.7", inheritModel: false, configuredByUser: true },
	});
	const classification = classifyTurn("use grok4.7 for reviewer for now", ambiguous);
	assert.equal(classification.userModelSelection?.status, "ambiguous");
	assert.ok((classification.userModelSelection?.candidateModels?.length ?? 0) > 1);

	const state = createDelegationState();
	resetTurnState(state, classification);
	const attempt = { role: "reviewer", provider: "xai", model: "grok-4.7", task: "review" };
	const blocked = evaluateSubagentCall(state, ambiguous, attempt);
	assert.equal(blocked.allowed, false);
	assert.match(blocked.reason ?? "", /ambiguous/i);
	assert.match(blocked.reason ?? "", /grok4\.7/i);
	const blockedWithoutOverride = evaluateSubagentCall(state, ambiguous, { role: "reviewer", task: "review" });
	assert.equal(blockedWithoutOverride.allowed, false);
	assert.match(blockedWithoutOverride.reason ?? "", /ambiguous/i);

	const ordinaryCfg = selectionConfig({
		reviewer: { provider: "xai", model: "grok-4.7", inheritModel: false, configuredByUser: true },
	});
	const ordinaryState = createDelegationState();
	resetTurnState(ordinaryState, classifyTurn("Review this diff", ordinaryCfg));
	const agentNamed = { role: "reviewer", provider: "xai", model: "grok-4.7", task: "review" };
	const denied = evaluateSubagentCall(ordinaryState, ordinaryCfg, agentNamed);
	assert.equal(denied.allowed, false);
	assert.equal(denied.kind, "explicit-override");
});

test("retro-07: generic model/provider mentions do not authorize agent model overrides", () => {
	const cfg = selectionConfig({
		reviewer: { provider: "xai", model: "grok-4.7", inheritModel: false, configuredByUser: true },
	});
	const state = createDelegationState();
	const classification = classifyTurn("Please inspect the model and provider configuration", cfg);
	resetTurnState(state, classification);
	assert.equal(classification.promptHasModelMention, true);

	const attempt = { role: "reviewer", provider: "example", model: "other-model", task: "review" };
	const denied = evaluateSubagentCall(state, cfg, attempt);
	assert.equal(denied.allowed, false);
	assert.equal(denied.kind, "explicit-override");
	assert.match(denied.reason ?? "", /Omit provider\/model|explicit user model selection/i);

	// A quota mention is not authorization for a different model either.
	const quotaState = createDelegationState();
	resetTurnState(quotaState, classifyTurn("The model provider hit a quota; fall back", cfg));
	const quotaAttempt = { role: "reviewer", provider: "example", model: "other-model", task: "review" };
	const quotaDenied = evaluateSubagentCall(quotaState, cfg, quotaAttempt);
	assert.equal(quotaDenied.allowed, false);
	assert.equal(quotaDenied.kind, "explicit-override");
});

test("retro-07: selection does not persist into a subsequent ordinary request or mutate role defaults", () => {
	const cfg = selectionConfig({
		reviewer: { provider: "example", model: "review-default", inheritModel: false, configuredByUser: true },
		"security-reviewer": { provider: "xai", model: "grok-4.7", inheritModel: false, configuredByUser: true },
	});
	const before = JSON.stringify(cfg.roles.reviewer);
	const state = createDelegationState();
	resetTurnState(state, classifyTurn("use grok4.7 for reviewer for now", cfg));

	const selected: Record<string, unknown> = { role: "reviewer", task: "review" };
	const selectedEval = evaluateSubagentCall(state, cfg, selected);
	assert.equal(selectedEval.allowed, true, selectedEval.reason);
	assert.equal(selectedEval.patches[0]?.provider, "xai");
	assert.equal(selectedEval.patches[0]?.model, "grok-4.7");
	assert.equal(JSON.stringify(cfg.roles.reviewer), before, "selection must not mutate persistent role defaults");

	resetTurnState(state, classifyTurn("Now review another ordinary change", cfg));
	assert.equal(state.userModelSelection, undefined);
	const after: Record<string, unknown> = { role: "reviewer", task: "review" };
	const afterEval = evaluateSubagentCall(state, cfg, after);
	assert.equal(afterEval.allowed, true, afterEval.reason);
	assert.equal(afterEval.patches[0]?.provider, "example");
	assert.equal(afterEval.patches[0]?.model, "review-default");

	const carried = { role: "reviewer", provider: "xai", model: "grok-4.7", task: "review" };
	const carriedEval = evaluateSubagentCall(state, cfg, carried);
	assert.equal(carriedEval.allowed, false);
	assert.equal(carriedEval.kind, "explicit-override");
});

test("retro-07: negated model instructions are not affirmative selections", () => {
	const cfg = selectionConfig({
		reviewer: { provider: "example", model: "review-default", inheritModel: false, configuredByUser: true },
		coder: { provider: "xai", model: "grok-4.7", inheritModel: false, configuredByUser: true },
	});
	const negatedPrompts = [
		"Do not use grok4.7 for reviewer.",
		"Don't use grok4.7 for reviewer for now",
		"Never use grok4.7 for reviewer",
		"Please do not use grok4.7 for reviewer",
		"Do not, under any circumstances, use grok4.7 for reviewer",
		"For reviewer, do not use grok4.7",
	];
	for (const prompt of negatedPrompts) {
		const classification = classifyTurn(prompt, cfg);
		assert.equal(classification.userModelSelection, undefined, `negated selection must not resolve: ${prompt}`);

		const state = createDelegationState();
		resetTurnState(state, classification);
		const implicit: Record<string, unknown> = { role: "reviewer", task: "review" };
		const routed = evaluateSubagentCall(state, cfg, implicit);
		assert.equal(routed.allowed, true, routed.reason);
		assert.equal(routed.patches[0]?.provider, "example", `negated selection must not auto-apply: ${prompt}`);
		assert.equal(routed.patches[0]?.model, "review-default", `negated selection must not auto-apply: ${prompt}`);

		const explicit = { role: "reviewer", provider: "xai", model: "grok-4.7", task: "review" };
		const denied = evaluateSubagentCall(state, cfg, explicit);
		assert.equal(denied.allowed, false, `negated selection must not authorize override: ${prompt}`);
		assert.equal(denied.kind, "explicit-override");
	}

	const mixed = classifyTurn("Do not use grok4.7 for reviewer; use grok4.7 for coder", cfg);
	assert.equal(mixed.userModelSelection?.status, "resolved");
	assert.equal(mixed.userModelSelection?.role, "coder");
	assert.equal(mixed.userModelSelection?.provider, "xai");
	assert.equal(mixed.userModelSelection?.model, "grok-4.7");

	const commaContrast = classifyTurn("Do not use grok4.7 for reviewer, use grok4.7 for coder", cfg);
	assert.equal(commaContrast.userModelSelection?.status, "resolved");
	assert.equal(commaContrast.userModelSelection?.role, "coder");
	assert.equal(commaContrast.userModelSelection?.model, "grok-4.7");
});

test("retro-07: runtime negated model instruction neither routes reviewer nor authorizes override", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "retro07-negated-"));
	try {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				delegation: {
					roles: {
						reviewer: { provider: "example", model: "review-default" },
						coder: { provider: "example", model: "coding-model" },
					},
				},
			}),
			"utf8",
		);
		const env = {
			PI_CODING_AGENT_DIR: path.join(cwd, ".agent"),
			[DELEGATION_CONFIG_ENV]: undefined,
			[DELEGATION_ENV]: "enforce",
		};
		const previous = new Map<string, string | undefined>();
		for (const [key, value] of Object.entries(env)) {
			previous.set(key, process.env[key]);
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		try {
			const runtime = { models: [{ provider: "xai", id: "grok-4.7" }] };
			const host = createFakeHost({
				sessionId: "retro-07-negated",
				cwd,
				trusted: true,
				model: { provider: "example", id: "parent/model" },
				modelRegistry: {
					runtime,
					getAll() {
						return this.runtime.models;
					},
					getProviderAuthStatus() {
						return { configured: true };
					},
				},
			});
			orchestratorExtension(host.pi, { role: "parent" });
			await host.fire("session_start", {});
			const prompt = async (text: string) => {
				await host.fire("input", { text, source: "interactive" });
				await host.fire("before_agent_start", {
					type: "before_agent_start",
					messageType: "user",
					prompt: text,
					systemPrompt: "base system prompt",
					systemPromptOptions: { sections: {} },
				});
				await host.fire("turn_start", { turnIndex: 0 });
			};
			await host.fire("tool_result", {
				toolName: "write",
				input: { path: path.join(cwd, "src", "feature.ts"), content: "export const a = 1;\n" },
				isError: false,
				content: [],
			});

			await prompt("Do not use grok4.7 for reviewer.");
			const implicit: Record<string, unknown> = { role: "reviewer", task: "review the diff" };
			assert.equal(await host.fire("tool_call", { toolName: "subagent", input: implicit }), undefined);
			assert.equal(implicit.provider, "example", "negated model must not be auto-applied to reviewer");
			assert.equal(implicit.model, "review-default", "negated model must not be auto-applied to reviewer");
			await host.fire("tool_execution_end", { toolName: "subagent" });

			const explicit = (await host.fire("tool_call", {
				toolName: "subagent",
				input: { role: "reviewer", provider: "xai", model: "grok-4.7", task: "review" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(explicit?.block, true, "negated model must not authorize an explicit override");
			assert.match(explicit?.reason ?? "", /Omit provider\/model|explicit user model selection/i);

			await prompt("use grok4.7 for reviewer for now");
			const affirmative: Record<string, unknown> = { role: "reviewer", task: "review the diff" };
			assert.equal(await host.fire("tool_call", { toolName: "subagent", input: affirmative }), undefined);
			assert.equal(affirmative.provider, "xai", "affirmative user selection still routes reviewer");
			assert.equal(affirmative.model, "grok-4.7", "affirmative user selection still routes reviewer");
		} finally {
			for (const [key, value] of previous) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	} finally {
		await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("retro-07: runtime dispatch resolves a registry-only selected model through receiver-bound registry methods", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "retro07-runtime-"));
	try {
		await mkdir(path.join(cwd, ".pi"), { recursive: true });
		await writeFile(
			path.join(cwd, ".pi", "orchestrator.json"),
			JSON.stringify({
				version: 1,
				delegation: {
					roles: {
						reviewer: { provider: "example", model: "review-default" },
						coder: { provider: "example", model: "coding-model" },
					},
				},
			}),
			"utf8",
		);
		const env = {
			PI_CODING_AGENT_DIR: path.join(cwd, ".agent"),
			[DELEGATION_CONFIG_ENV]: undefined,
			[DELEGATION_ENV]: "enforce",
		};
		const previous = new Map<string, string | undefined>();
		for (const [key, value] of Object.entries(env)) {
			previous.set(key, process.env[key]);
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		try {
			const runtime = { models: [{ provider: "xai", id: "grok-4.7" }] };
			const host = createFakeHost({
				sessionId: "retro-07-runtime",
				cwd,
				trusted: true,
				model: { provider: "example", id: "parent/model" },
				modelRegistry: {
					runtime,
					getAll() {
						return this.runtime.models;
					},
					getProviderAuthStatus() {
						return { configured: true };
					},
				},
			});
			orchestratorExtension(host.pi, { role: "parent" });
			await host.fire("session_start", {});
			const prompt = async (text: string) => {
				await host.fire("input", { text, source: "interactive" });
				await host.fire("before_agent_start", {
					type: "before_agent_start",
					messageType: "user",
					prompt: text,
					systemPrompt: "base system prompt",
					systemPromptOptions: { sections: {} },
				});
				await host.fire("turn_start", { turnIndex: 0 });
			};
			await host.fire("tool_result", {
				toolName: "write",
				input: { path: path.join(cwd, "src", "feature.ts"), content: "export const a = 1;\n" },
				isError: false,
				content: [],
			});

			await prompt("use grok4.7 for reviewer for now");
			const selectedInput: Record<string, unknown> = { role: "reviewer", task: "review the diff" };
			assert.equal(await host.fire("tool_call", { toolName: "subagent", input: selectedInput }), undefined);
			assert.equal(selectedInput.provider, "xai");
			assert.equal(selectedInput.model, "grok-4.7");

			const unrelated = (await host.fire("tool_call", {
				toolName: "subagent",
				input: { role: "coder", provider: "xai", model: "grok-4.7", task: "edit" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(unrelated?.block, true);
			assert.match(unrelated?.reason ?? "", /reviewer/i);

			await prompt("Review another ordinary diff");
			const carried = (await host.fire("tool_call", {
				toolName: "subagent",
				input: { role: "reviewer", provider: "xai", model: "grok-4.7", task: "review" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(carried?.block, true);
			assert.match(carried?.reason ?? "", /Omit provider\/model/);

			// An extension-originated prompt cannot authorize a model selection.
			await host.fire("input", { text: "use grok4.7 for reviewer for now", source: "extension" });
			await host.fire("before_agent_start", {
				type: "before_agent_start",
				messageType: "user",
				prompt: "use grok4.7 for reviewer for now",
				systemPrompt: "base system prompt",
				systemPromptOptions: { sections: {} },
			});
			await host.fire("turn_start", { turnIndex: 0 });
			const extensionOverride = (await host.fire("tool_call", {
				toolName: "subagent",
				input: { role: "reviewer", provider: "xai", model: "grok-4.7", task: "review" },
			})) as { block?: boolean; reason?: string } | undefined;
			assert.equal(extensionOverride?.block, true);
			assert.match(extensionOverride?.reason ?? "", /Omit provider\/model|explicit user model selection/i);
		} finally {
			for (const [key, value] of previous) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	} finally {
		await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
