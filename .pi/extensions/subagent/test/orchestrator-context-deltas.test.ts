import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
	CONTEXT_DELTA_ENTRY_TYPE,
	CONTEXT_DELTA_MESSAGE_TYPE,
	MAX_CONTEXT_DELTA_MESSAGE_BYTES,
	cacheReportFromUsage,
	registerContextDeltaRuntime,
	serializeContextDelta,
	type ContextDelta,
	type ContextDeltaRuntime,
} from "../../orchestrator/context-delta.ts";
import orchestratorExtension from "../../orchestrator/index.ts";
import { createFakeHost, type FakeHost } from "./fake-pi.ts";
import { withEnv } from "./helpers.ts";

const FIXED_NOW = 1_800_000_000_000;
const SENTINEL = "uce13-synthetic-secret-do-not-persist";

function startRuntime(sessionId: string, actor: "parent" | "worker" = "parent") {
	const host = createFakeHost({ sessionId });
	const runtime = registerContextDeltaRuntime(host.pi, {
		actor,
		contextId: sessionId,
		idSeed: "uce13-fixed-seed",
		now: () => FIXED_NOW,
	});
	return { host, runtime };
}

function delivered(host: FakeHost): ContextDelta[] {
	return host.messages
		.filter((entry) => entry.message.customType === CONTEXT_DELTA_MESSAGE_TYPE)
		.map((entry) => {
			const details = entry.message.details as { delta?: ContextDelta } | undefined;
			assert.ok(details?.delta, "the public delivery seam carries the typed delta");
			return details.delta;
		});
}

function records(host: FakeHost, action: string): Record<string, unknown>[] {
	return host.appended
		.filter((entry) => entry.customType === CONTEXT_DELTA_ENTRY_TYPE)
		.map((entry) => entry.data as Record<string, unknown>)
		.filter((data) => data.action === action);
}

async function withTempDir<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce13-context-deltas-"));
	try {
		return await fn(cwd);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}

function prompt(systemPrompt = "BASE SYSTEM PREFIX") {
	return {
		messageType: "user",
		prompt: "Implement feature",
		systemPrompt,
		systemPromptOptions: { sections: { base: "stable base section" } },
	};
}

test("Q24/Q25: a changed state appends one ordered redacted delta; unchanged builds and replay have no duplicate effect", async () => {
	const { host, runtime } = startRuntime("parent-fixed");
	const initial = runtime.build({ prefix: "BASE SYSTEM PREFIX", structureVersion: 3 });
	assert.equal(initial.rebuilt, false);

	const first = runtime.publish({
		kind: "mode",
		deltaId: "mode:implement:fixed",
		payload: {
			mode: "implement",
			budget: { used: 1, cap: 6 },
			note: `password = "${SENTINEL}"`,
		},
	});
	assert.ok(first);
	assert.equal(first.sequence, 1);
	assert.equal(first.baseStructureVersion, 3);
	assert.equal(first.deltaId, "mode:implement:fixed");
	assert.equal(
		runtime.publish({
			kind: "mode",
			deltaId: "mode:implement:fixed",
			payload: {
				mode: "implement",
				budget: { used: 1, cap: 6 },
				note: `password = "${SENTINEL}"`,
			},
		}),
		null,
		"unchanged state emits nothing",
	);

	const event = prompt();
	await host.fire("before_agent_start", event);
	assert.equal(event.systemPrompt, "BASE SYSTEM PREFIX");
	assert.deepEqual(event.systemPromptOptions.sections, { base: "stable base section" });
	assert.equal(delivered(host).length, 1);
	assert.equal(delivered(host)[0]?.deltaId, first.deltaId);
	const serializedMessage = String(host.messages[0]?.message.content);
	assert.match(serializedMessage, /sequence="1"/);
	assert.match(serializedMessage, /base-structure-version="3"/);
	assert.match(serializedMessage, /kind="mode"/);
	assert.ok(Buffer.byteLength(serializedMessage, "utf8") <= MAX_CONTEXT_DELTA_MESSAGE_BYTES);
	assert.doesNotMatch(JSON.stringify(host.messages), new RegExp(SENTINEL));
	assert.doesNotMatch(JSON.stringify(host.appended), new RegExp(SENTINEL));
	assert.match(serializedMessage, /\[redacted\]/);

	const messageCount = host.messages.length;
	assert.equal(runtime.deliver(first), false, "replay is suppressed by stable deltaId");
	assert.equal(host.messages.length, messageCount);
	assert.equal(records(host, "suppressed").at(-1)?.reason, "duplicate-delta-id");

	const beforeUnchanged = runtime.serialize();
	assert.equal(runtime.build({ prefix: "BASE SYSTEM PREFIX", structureVersion: 3 }).rebuilt, false);
	assert.equal(runtime.serialize(), beforeUnchanged, "an unchanged build is byte-identical and records no rebuild");

	const huge = runtime.publish({
		kind: "progress",
		payload: { text: `password=${SENTINEL} ${"x".repeat(20_000)}` },
	});
	assert.ok(huge);
	await host.fire("before_agent_start", prompt());
	const all = delivered(host);
	assert.deepEqual(all.map((delta) => delta.sequence), [1, 2], "delivery remains ordered");
	const hugeMessage = host.messages.at(-1)?.message.content ?? "";
	assert.ok(Buffer.byteLength(String(hugeMessage), "utf8") <= MAX_CONTEXT_DELTA_MESSAGE_BYTES);
	assert.doesNotMatch(JSON.stringify(host.messages), new RegExp(SENTINEL));
});

test("Q24/Q28: deduplication is per execution context, never assumed shared between parent and worker", () => {
	const parent = startRuntime("parent-context", "parent");
	const worker = startRuntime("worker-context", "worker");
	const input = {
		kind: "permission" as const,
		deltaId: "permission:git-push:session-fixed",
		payload: { capability: "git:push", scope: "session", state: "granted" },
	};
	const parentDelta = parent.runtime.publish(input);
	const workerDelta = worker.runtime.publish(input);
	assert.ok(parentDelta);
	assert.ok(workerDelta);
	assert.equal(parentDelta.deltaId, workerDelta.deltaId, "the same state update can target both contexts");

	assert.equal(parent.runtime.deliver(parentDelta), true);
	assert.equal(worker.runtime.deliver(workerDelta), true);
	assert.equal(parent.runtime.deliver(parentDelta), false);
	assert.equal(worker.runtime.deliver(workerDelta), false);
	assert.equal(delivered(parent.host).length, 1);
	assert.equal(delivered(worker.host).length, 1);
	assert.equal(records(parent.host, "suppressed").length, 1);
	assert.equal(records(worker.host, "suppressed").length, 1);
	assert.equal(parent.runtime.getState().cache.source, "unknown");
	assert.equal(worker.runtime.getState().cache.source, "unknown");
});

test("Q25: temporary updates never rebuild; every permitted structural rebuild has an explicit recorded reason", async () => {
	const { host, runtime } = startRuntime("rebuild-context");
	runtime.build({ prefix: "PREFIX-V1", structureVersion: 1 });
	const temporary: Parameters<ContextDeltaRuntime["publish"]>[0][] = [
		{ kind: "mode", payload: { mode: "review" } },
		{ kind: "permission", payload: { capability: "gh:write", state: "denied" } },
		{ kind: "skill", payload: { skill: "implement", state: "active" } },
		{ kind: "worklog", payload: { runId: "run-fixed", text: "checkpoint" } },
		{ kind: "progress", payload: { used: 2, cap: 6 } },
		{ kind: "catalog-restriction", payload: { tool: "bash", state: "temporary-deny" } },
	];
	for (const input of temporary) assert.ok(runtime.publish(input));
	assert.equal(runtime.getState().rebuilds.length, 0);
	assert.equal(runtime.getState().prefix, "PREFIX-V1");

	const avoided = runtime.build({ prefix: "TEMPORARY-REWRITE", structureVersion: 1 });
	assert.equal(avoided.rebuilt, false);
	assert.equal(avoided.prefix, "PREFIX-V1");
	assert.equal(records(host, "suppressed").at(-1)?.reason, "avoidable-rebuild");
	const sdkResult = await host.fire("before_agent_start", prompt("TEMPORARY-REWRITE"));
	assert.deepEqual(
		sdkResult,
		{ systemPrompt: "PREFIX-V1" },
		"the actual SDK prompt override must render the retained prefix, not the changed input",
	);

	const compaction = runtime.rebuild({ reason: "sdk-compaction", prefix: "PREFIX-COMPACTED", structureVersion: 1 });
	const fork = runtime.rebuild({ reason: "session-fork-initialization", prefix: "PREFIX-FORK", structureVersion: 1 });
	const catalog = runtime.rebuild({ reason: "catalog-structure-version-change", prefix: "PREFIX-V2", structureVersion: 2 });
	const explicit = runtime.rebuild({ reason: "explicit-unavoidable", prefix: "PREFIX-EXPLICIT", structureVersion: 2, detail: "SDK context replacement" });
	for (const record of [compaction, fork, catalog, explicit]) {
		assert.equal(record.at, FIXED_NOW);
		assert.match(record.prefixBeforeSha256, /^[a-f0-9]{64}$/);
		assert.match(record.prefixAfterSha256, /^[a-f0-9]{64}$/);
	}
	assert.deepEqual(runtime.getState().rebuilds.map((record) => record.reason), [
		"sdk-compaction",
		"session-fork-initialization",
		"catalog-structure-version-change",
		"explicit-unavoidable",
	]);
	assert.equal(records(host, "rebuild").length, 4);
	assert.equal(runtime.getState().structureVersion, 2);
});

test("Q28: fixed clock/seed fixtures are canonical and cache claims use measured fields or unknown", () => {
	const fixture = () => {
		const { host, runtime } = startRuntime("fixed-fixture-context");
		runtime.build({ prefix: "FIXED PREFIX\nline two", structureVersion: 7 });
		runtime.publish({
			kind: "progress",
			deltaId: "progress:fixed-budget",
			payload: { budget: { used: 3, cap: 8 }, items: [{ id: "b", value: 2 }, { id: "a", value: 1 }] },
		});
		runtime.recordUsage({ uncachedInput: 10, cacheRead: 20, cacheWrite: 5, output: 7, cost: 0.25 });
		runtime.flush();
		return { host, serialized: runtime.serialize() };
	};
	const first = fixture();
	const second = fixture();
	assert.equal(first.serialized, second.serialized);
	const canonical = JSON.parse(first.serialized) as { cache: ReturnType<typeof cacheReportFromUsage> };
	assert.deepEqual(canonical.cache, {
		source: "measured",
		uncachedInput: 10,
		cacheRead: 20,
		cacheWrite: 5,
		output: 7,
		cost: 0.25,
		promptTokens: 35,
		cacheHitRate: 20 / 35,
	});

	const missing = cacheReportFromUsage({ uncachedInput: null, cacheRead: 20, cacheWrite: 5, output: null, cost: null });
	assert.equal(missing.promptTokens, "unknown");
	assert.equal(missing.cacheHitRate, "unknown");
	assert.equal(missing.output, "unknown");
	assert.equal(missing.cost, "unknown");
	assert.equal(missing.cacheRead, 20, "independent known fields remain known");
	assert.equal(cacheReportFromUsage(null).source, "unknown");
	assert.equal(cacheReportFromUsage(null).cacheHitRate, "unknown", "missing telemetry is not a zero hit rate");

	const labelled = startRuntime("volatile-session-id");
	labelled.runtime.build({ prefix: "FIXED PREFIX", structureVersion: 1 });
	const delta = labelled.runtime.publish({ kind: "worklog", payload: { runId: "volatile-run-id", text: "checkpoint" } });
	assert.ok(delta);
	labelled.runtime.flush();
	const withLabels = labelled.runtime.serialize({
		labels: {
			"volatile-session-id": "session:<stable>",
			"volatile-run-id": "run:<stable>",
			[delta.deltaId]: "delta:<stable>",
		},
	});
	assert.doesNotMatch(withLabels, /volatile-session-id|volatile-run-id|ctxdl_[a-f0-9]/);
	assert.match(withLabels, /session:<stable>/);
	assert.match(withLabels, /run:<stable>/);
	assert.match(withLabels, /delta:<stable>/);
});

test("Q25: an unchanged build consumes a recorded compaction authorization before any later rewrite", () => {
	const { host, runtime } = startRuntime("compaction-prefix-authorization");
	runtime.build({ prefix: "BASE PREFIX", structureVersion: 1 });
	runtime.rebuild({ reason: "sdk-compaction" });
	assert.equal(runtime.build({ prefix: "BASE PREFIX", structureVersion: 1 }).rebuilt, false);
	const avoided = runtime.build({ prefix: "UNRECORDED REWRITE", structureVersion: 1 });
	assert.equal(avoided.rebuilt, false);
	assert.equal(avoided.prefix, "BASE PREFIX");
	assert.equal(records(host, "suppressed").at(-1)?.reason, "avoidable-rebuild");
});

test("Q24/Q25 runtime wiring: delegation mode changes append deltas without rewriting the original prefix", async () => {
	await withTempDir(async (cwd) => {
		const host = createFakeHost({ sessionId: "delegation-fixed", cwd });
		orchestratorExtension(host.pi, { contextDeltaOptions: { idSeed: "fixed", now: () => FIXED_NOW } });
		await host.fire("session_start", { reason: "startup" });

		const first = prompt();
		await host.fire("before_agent_start", first);
		assert.equal(first.systemPrompt, "BASE SYSTEM PREFIX");
		assert.deepEqual(first.systemPromptOptions.sections, { base: "stable base section" });
		const initialDeltas = delivered(host);
		assert.equal(initialDeltas.filter((delta) => delta.kind === "mode").length, 1);

		await host.fire("before_agent_start", prompt());
		assert.equal(delivered(host).length, initialDeltas.length, "identical input emits no delta");

		await host.runCommand("delegation", "enforce");
		const beforeModeChange = delivered(host).length;
		const changed = prompt();
		await host.fire("before_agent_start", changed);
		assert.equal(changed.systemPrompt, "BASE SYSTEM PREFIX");
		assert.deepEqual(changed.systemPromptOptions.sections, { base: "stable base section" });
		assert.equal(delivered(host).length, beforeModeChange + 1, "one mode update produces one delta");
		assert.equal(delivered(host).at(-1)?.kind, "mode");
		assert.equal(records(host, "rebuild").length, 0, "a temporary mode change is not structural");
	});
});

test("Q24/Q25 production compaction wiring records the rebuild and restores the complete current mode delta", async () => {
	await withTempDir(async (cwd) => {
		const host = createFakeHost({ sessionId: "compaction-fixed", cwd });
		orchestratorExtension(host.pi, { contextDeltaOptions: { idSeed: "fixed", now: () => FIXED_NOW } });
		await host.fire("session_start", { reason: "startup" });
		await host.fire("before_agent_start", prompt());
		const initialModeCount = delivered(host).filter((delta) => delta.kind === "mode").length;
		assert.equal(initialModeCount, 1);

		await host.fire("session_compact", { reason: "threshold" });
		assert.deepEqual(records(host, "rebuild").map((record) => record.reason), ["sdk-compaction"]);

		const compacted = prompt("POST-COMPACTION BASE PREFIX");
		await host.fire("before_agent_start", compacted);
		assert.equal(compacted.systemPrompt, "POST-COMPACTION BASE PREFIX");
		assert.deepEqual(compacted.systemPromptOptions.sections, { base: "stable base section" });
		const modes = delivered(host).filter((delta) => delta.kind === "mode");
		assert.equal(modes.length, initialModeCount + 1, "compaction re-emits current state once, not historical deltas");
		const restored = modes.at(-1)?.payload as { section?: string; directive?: string };
		assert.match(restored.section ?? "", /Override: route edit\/build/);
		assert.match(restored.section ?? "", /Escape: `!direct`/);
		assert.match(restored.directive ?? "", /Mode: implement/);
		assert.equal(records(host, "suppressed").some((record) => record.reason === "avoidable-rebuild"), false);
	});
});

test("review 1: delta payloads redact sensitive object keys, quoted JSON assignments, and token environment variables", () => {
	const { host, runtime } = startRuntime("redaction-review-1");
	const delta = runtime.publish({
		kind: "worklog",
		payload: {
			password: "SYNTHETIC_13",
			nested: { GH_TOKEN: "SYNTHETIC_13", safe: "retain this evidence" },
			json: '{"password":"SYNTHETIC_13","GH_TOKEN":"SYNTHETIC_13","access-token":"SYNTHETIC_13"}',
			environment: "export GH_TOKEN=SYNTHETIC_13",
		},
	});
	assert.ok(delta);
	runtime.flush();

	for (const persisted of [JSON.stringify(host.messages), JSON.stringify(host.appended), runtime.serialize()]) {
		assert.doesNotMatch(persisted, /SYNTHETIC_13/);
		assert.match(persisted, /\[redacted\]/);
	}
	assert.match(JSON.stringify(host.messages), /retain this evidence/);
});

test("review 1: the compaction producer cannot leak a token from a todo into messages or audit entries", async () => {
	await withTempDir(async (cwd) => {
		const todosDir = path.join(cwd, "todos");
		await mkdir(todosDir, { recursive: true });
		await writeFile(
			path.join(todosDir, "aaaaaaaa.md"),
			`${JSON.stringify({ id: "aaaaaaaa", title: "rotate GH_TOKEN=SYNTHETIC_13", status: "open" })}\n`,
		);
		await withEnv({ PI_TODO_PATH: todosDir }, async () => {
			const host = createFakeHost({ sessionId: "compaction-redaction-review-1", cwd });
			orchestratorExtension(host.pi, { contextDeltaOptions: { idSeed: "fixed", now: () => FIXED_NOW } });
			await host.fire("session_start", { reason: "startup" });
			await host.fire("session_compact", { reason: "manual" });

			assert.ok(delivered(host).some((delta) => delta.kind === "progress"));
			for (const persisted of [JSON.stringify(host.messages), JSON.stringify(host.appended)]) {
				assert.doesNotMatch(persisted, /SYNTHETIC_13/);
				assert.match(persisted, /\[redacted\]/);
			}
		});
	});
});

test("review 6: compaction delivers pending permission and current mode without waiting for another prompt", async () => {
	await withTempDir(async (cwd) => {
		const host = createFakeHost({ sessionId: "compaction-pending-review-6", cwd, hasUI: true });
		(host.ctx.ui as unknown as { select: () => Promise<string> }).select = async () => "Allow for session";
		orchestratorExtension(host.pi, { contextDeltaOptions: { idSeed: "fixed", now: () => FIXED_NOW } });
		await host.fire("session_start", { reason: "startup" });
		await host.fire("before_agent_start", { ...prompt(), prompt: "!direct run policy test" });
		const initialModeCount = delivered(host).filter((delta) => delta.kind === "mode").length;
		assert.equal(initialModeCount, 1);

		await host.fire("tool_call", { toolName: "bash", input: { command: "git push origin feat" } });
		assert.equal(delivered(host).filter((delta) => delta.kind === "permission").length, 0);
		assert.equal(
			records(host, "emitted").some((record) => (record.delta as ContextDelta | undefined)?.kind === "permission"),
			true,
			"the grant was emitted but has not yet been delivered",
		);

		await host.fire("session_compact", { reason: "manual" });
		const afterCompaction = delivered(host);
		assert.equal(
			afterCompaction.filter((delta) => delta.kind === "permission").length,
			1,
			"compaction must not discard the undelivered authoritative grant",
		);
		assert.equal(
			afterCompaction.filter((delta) => delta.kind === "mode").length,
			initialModeCount + 1,
			"the current mode is restored for an automatic continuation, which has no new before_agent_start prompt",
		);
	});
});

test("review 6: compaction re-publication cannot duplicate retained pending state at the worker boundary", () => {
	const { host, runtime } = startRuntime("compaction-worker-republish-review-6", "worker");
	runtime.build({ prefix: "WORKER PREFIX" });
	const pending = runtime.publish({
		kind: "permission",
		payload: { capability: "git:push", scope: "session", state: "granted" },
	});
	assert.ok(pending);
	runtime.rebuild({ reason: "sdk-compaction" });

	const republished = runtime.publish({ kind: "permission", payload: pending.payload });
	assert.equal(republished, null, "the worker's current-state recovery must reuse the retained pending delta");
	runtime.flush();
	assert.equal(delivered(host).filter((delta) => delta.kind === "permission").length, 1);
});

function persistedDelta(delta: ContextDelta): Record<string, unknown> {
	return {
		type: "custom_message",
		id: `message-${delta.deltaId}`,
		customType: CONTEXT_DELTA_MESSAGE_TYPE,
		content: serializeContextDelta(delta),
		display: false,
		details: { delta },
	};
}

function persistedHostBranch(host: FakeHost): Record<string, unknown>[] {
	return [
		...host.appended.map((entry, index) => ({
			type: "custom",
			id: `audit-${index}`,
			customType: entry.customType,
			data: entry.data,
		})),
		...host.messages
			.filter((entry) => entry.message.customType === CONTEXT_DELTA_MESSAGE_TYPE)
			.map((entry, index) => ({
				type: "custom_message",
				id: `message-${index}`,
				customType: CONTEXT_DELTA_MESSAGE_TYPE,
				content: entry.message.content,
				display: entry.message.display,
				details: entry.message.details,
			})),
	];
}

test("review 7: reload restores active-branch delivered IDs, sequence, and fingerprints", async () => {
	await withTempDir(async (cwd) => {
		const first = createFakeHost({ sessionId: "reload-review-7", cwd });
		orchestratorExtension(first.pi, { contextDeltaOptions: { idSeed: "fixed", now: () => FIXED_NOW } });
		await first.fire("session_start", { reason: "startup" });
		await first.fire("before_agent_start", prompt());
		const originalMode = delivered(first).find((delta) => delta.kind === "mode");
		assert.ok(originalMode);
		const branch = persistedHostBranch(first);

		const resumed = createFakeHost({ sessionId: "reload-review-7", cwd, branch });
		orchestratorExtension(resumed.pi, { contextDeltaOptions: { idSeed: "fixed", now: () => FIXED_NOW } });
		await resumed.fire("session_start", { reason: "reload" });
		await resumed.fire("before_agent_start", prompt());
		assert.equal(delivered(resumed).length, 0, "repeating the delivered prompt must not emit its delta again");

		await resumed.runCommand("delegation", "enforce");
		await resumed.fire("before_agent_start", prompt());
		const changed = delivered(resumed).filter((delta) => delta.kind === "mode");
		assert.equal(changed.length, 1);
		assert.equal(changed[0]?.sequence, originalMode.sequence + 1);
		assert.notEqual(changed[0]?.deltaId, originalMode.deltaId);
	});
});

test("review 7: tree navigation reconciles replay state to the newly active branch", async () => {
	const original: ContextDelta = {
		deltaId: "mode:original",
		sequence: 4,
		baseStructureVersion: 1,
		kind: "mode",
		payload: { mode: "implement" },
	};
	const other: ContextDelta = {
		deltaId: "mode:other",
		sequence: 9,
		baseStructureVersion: 2,
		kind: "mode",
		payload: { mode: "review" },
	};
	const branch = [persistedDelta(original)];
	const host = createFakeHost({ sessionId: "tree-review-7", branch });
	const runtime = registerContextDeltaRuntime(host.pi, { contextId: "tree-review-7", idSeed: "fixed" });
	await host.fire("session_start", { reason: "resume" });
	assert.equal(runtime.getState().sequence, 4);
	assert.equal(runtime.publish({ kind: "mode", deltaId: original.deltaId, payload: original.payload }), null);

	branch.splice(0, branch.length, persistedDelta(other));
	await host.fire("session_tree", { newLeafId: "other", oldLeafId: "original" });
	assert.equal(runtime.getState().sequence, 9);
	assert.equal(runtime.publish({ kind: "mode", deltaId: other.deltaId, payload: other.payload }), null);
	const restored = runtime.publish({ kind: "mode", deltaId: original.deltaId, payload: original.payload });
	assert.ok(restored, "an ID absent from the newly active branch must not remain suppressed");
	assert.equal(restored.sequence, 10);
	assert.equal(runtime.getState().structureVersion, 2);

	branch.length = 0;
	await host.fire("session_tree", { newLeafId: "empty", oldLeafId: "other" });
	assert.equal(runtime.getState().sequence, 0);
	assert.equal(runtime.getState().structureVersion, 1, "an empty active branch must not inherit the old branch structure");
});

test("PR8 R14 a non-compaction catalog rebuild rebases pending updates instead of dropping them", () => {
	const { host, runtime } = startRuntime("pr8-r14-rebuild");
	runtime.build({ prefix: "PREFIX-V1", structureVersion: 1 });
	const pending = runtime.publish({
		kind: "skill",
		deltaId: "pr8-r14-skill",
		payload: { skill: "to-spec", state: "active" },
	});
	assert.ok(pending);
	const rebuild = runtime.rebuild({
		reason: "catalog-structure-version-change",
		prefix: "PREFIX-V2",
		structureVersion: 2,
	});
	assert.ok(rebuild);
	assert.equal(runtime.flush(), 1, "pending update is delivered against the new structure version");
	const deliveredDeltas = delivered(host);
	assert.equal(deliveredDeltas.length, 1);
	assert.equal(deliveredDeltas[0]!.deltaId, "pr8-r14-skill");
	assert.equal(deliveredDeltas[0]!.baseStructureVersion, 2);
	assert.equal(runtime.getState().pending.length, 0);
});
