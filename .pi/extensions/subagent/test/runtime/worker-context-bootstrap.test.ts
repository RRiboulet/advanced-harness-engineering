import assert from "node:assert/strict";
import { test } from "node:test";

import {
	CONTEXT_DELTA_ENTRY_TYPE,
	CONTEXT_DELTA_MESSAGE_TYPE,
	type ContextDelta,
} from "../../../orchestrator/context-delta.ts";
import { createSubagentExtension } from "../../index.ts";
import {
	WORKER_AUTHORIZATION_PREFIX,
	WORKER_LAUNCH_ENV,
	createExactWorkerGrant,
	resolveRepoPolicyContext,
	type WorkerLaunchRecord,
} from "../../../orchestrator/events.ts";
import { createFakeHost, type FakeHost } from "../fake-pi.ts";
import { withEnv } from "../helpers.ts";

const WORKER_ENV = {
	PI_SUBAGENT_CHILD: "1",
	PI_TMUX_SUBAGENT_CHILD: undefined,
	PI_SUBAGENT_RPC: "1",
	PI_ORCHESTRATOR_ROLE: "worker",
	PI_SUBAGENT_ROLE: "coder",
	PI_SUBAGENT_CAPABILITIES: "git:push",
	PI_ALLOW_CAPABILITIES: "",
	PI_SUBAGENT_MAX_TURNS: undefined,
};

function bootWorker(host: FakeHost): void {
	createSubagentExtension()(host.pi);
}

function bootstrapLaunch(): WorkerLaunchRecord {
	const repo = resolveRepoPolicyContext(process.cwd());
	return {
		parentSessionId: "session:parent-bootstrap",
		workerId: "worker:bootstrap",
		runId: "run:bootstrap",
		taskId: "task:bootstrap",
		repoId: repo.id,
		repoPolicyFile: repo.filePath,
		role: "coder",
		mode: "implement",
		tools: ["bash"],
		integrations: ["git", "local"],
		capabilityCeiling: ["git:push"],
		policyVersion: 1,
	};
}

function allowWorkerSession(launch: WorkerLaunchRecord) {
	return async (title: string): Promise<string> => {
		if (title.startsWith(WORKER_AUTHORIZATION_PREFIX)) {
			const request = JSON.parse(title.slice(WORKER_AUTHORIZATION_PREFIX.length)) as {
				capabilities: string[];
			} & Parameters<typeof createExactWorkerGrant>[0];
			return JSON.stringify({
				allowed: true,
				duration: "session",
				grant: createExactWorkerGrant(request, launch, request.capabilities, "session"),
			});
		}
		return "Allow for session";
	};
}

function prompt(systemPrompt = "WORKER SYSTEM PREFIX") {
	return {
		messageType: "user",
		prompt: "Complete the delegated task",
		systemPrompt,
		systemPromptOptions: { sections: { base: "stable base section" } },
	};
}

function deliveredDeltas(host: FakeHost): ContextDelta[] {
	return host.messages
		.filter((entry) => entry.message.customType === CONTEXT_DELTA_MESSAGE_TYPE)
		.map((entry) => {
			const details = entry.message.details as { delta?: ContextDelta } | undefined;
			assert.ok(details?.delta, "worker delivery carries the typed delta");
			return details.delta;
		});
}

test("actual RPC worker bootstrap builds context and delivers a session-permission delta", async () => {
	const launch = bootstrapLaunch();
	await withEnv({ ...WORKER_ENV, [WORKER_LAUNCH_ENV]: JSON.stringify(launch) }, async () => {
		const host = createFakeHost({ sessionId: "worker-context-bootstrap", hasUI: true, mode: "rpc" });
		host.ctx.ui.select = allowWorkerSession(launch) as typeof host.ctx.ui.select;
		bootWorker(host);

		assert.ok(host.handlers.has("before_agent_start"), "the child factory registers the shared context-build seam");
		await host.fire("session_start", { reason: "startup" });
		const initial = prompt();
		await host.fire("before_agent_start", initial);
		assert.equal(initial.systemPrompt, "WORKER SYSTEM PREFIX");

		const decision = await host.fire("tool_call", {
			toolName: "bash",
			toolCallId: "worker-push-1",
			input: { command: "git push origin main" },
		});
		assert.equal(decision, undefined, "the explicit session grant allows the call");

		await host.fire("turn_end", {
			outcome: "completed",
			toolResults: [{ id: "worker-push-1" }],
			entries: [],
		});
		const permissions = deliveredDeltas(host).filter((delta) => delta.kind === "permission");
		assert.equal(permissions.length, 1, "the active turn boundary delivers the grant without another prompt");
		assert.deepEqual(permissions[0]?.payload, {
			capability: "git:push",
			scope: "session",
			state: "granted",
		});

		const next = prompt();
		await host.fire("before_agent_start", next);
		assert.equal(next.systemPrompt, "WORKER SYSTEM PREFIX", "permission state does not rewrite the prefix");
		assert.deepEqual(next.systemPromptOptions.sections, { base: "stable base section" });
		assert.equal(deliveredDeltas(host).filter((delta) => delta.kind === "permission").length, 1);
	});
});

test("actual RPC worker compaction records a rebuild and restores current permission and progress state", async () => {
	const launch = bootstrapLaunch();
	await withEnv({ ...WORKER_ENV, PI_SUBAGENT_MAX_TURNS: "6", [WORKER_LAUNCH_ENV]: JSON.stringify(launch) }, async () => {
		const host = createFakeHost({ sessionId: "worker-compaction-bootstrap", hasUI: true, mode: "rpc" });
		host.ctx.ui.select = allowWorkerSession(launch) as typeof host.ctx.ui.select;
		bootWorker(host);
		await host.fire("session_start", { reason: "startup" });
		await host.fire("before_agent_start", prompt());
		await host.fire("tool_call", {
			toolName: "bash",
			toolCallId: "worker-push-compaction",
			input: { command: "git push origin main" },
		});
		await host.fire("before_agent_start", prompt());
		for (const turn of [1, 2, 3]) {
			await host.fire("turn_end", {
				outcome: "completed",
				toolResults: [{ id: String(turn) }],
				entries: [],
			});
		}
		await host.fire("before_agent_start", prompt());
		assert.equal(deliveredDeltas(host).filter((delta) => delta.kind === "permission").length, 1);
		assert.equal(deliveredDeltas(host).filter((delta) => delta.kind === "progress").length, 1);

		assert.ok(host.handlers.has("session_compact"), "the child factory registers compaction recovery");
		await host.fire("session_compact", { reason: "threshold" });
		const rebuilds = host.appended
			.filter((entry) => entry.customType === CONTEXT_DELTA_ENTRY_TYPE)
			.map((entry) => entry.data as Record<string, unknown>)
			.filter((data) => data.action === "rebuild");
		assert.equal(rebuilds.at(-1)?.reason, "sdk-compaction");
		const permissions = deliveredDeltas(host).filter((delta) => delta.kind === "permission");
		const progress = deliveredDeltas(host).filter((delta) => delta.kind === "progress");
		assert.equal(permissions.length, 2, "the current session grant is regenerated after compaction");
		assert.equal(progress.length, 2, "the latest budget advisory is regenerated after compaction");
		assert.notEqual(permissions[0]?.deltaId, permissions[1]?.deltaId);
		assert.notEqual(progress[0]?.deltaId, progress[1]?.deltaId);
		assert.ok((permissions[1]?.sequence ?? 0) > (permissions[0]?.sequence ?? 0));
		assert.ok((progress[1]?.sequence ?? 0) > (progress[0]?.sequence ?? 0));

		const compacted = prompt("POST-COMPACTION WORKER PREFIX");
		await host.fire("before_agent_start", compacted);
		assert.equal(compacted.systemPrompt, "POST-COMPACTION WORKER PREFIX");
		const suppressions = host.appended
			.filter((entry) => entry.customType === CONTEXT_DELTA_ENTRY_TYPE)
			.map((entry) => entry.data as Record<string, unknown>)
			.filter((data) => data.action === "suppressed");
		assert.equal(suppressions.some((data) => data.reason === "avoidable-rebuild"), false);
	});
});

test("actual RPC worker delivers turn-budget advisories at active turn boundaries without another prompt", async () => {
	await withEnv({ ...WORKER_ENV, PI_SUBAGENT_MAX_TURNS: "6" }, async () => {
		const host = createFakeHost({ sessionId: "worker-progress-bootstrap", hasUI: true, mode: "rpc" });
		bootWorker(host);
		await host.fire("session_start", { reason: "startup" });
		await host.fire("before_agent_start", prompt());

		for (const turn of [1, 2]) {
			const result = await host.fire("turn_end", {
				outcome: "completed",
				toolResults: [{ id: String(turn) }],
				entries: [],
			});
			assert.equal(result, undefined);
		}
		const warningTurn = await host.fire("turn_end", {
			outcome: "completed",
			toolResults: [{ id: "3" }],
			entries: [],
		});
		assert.equal(warningTurn, undefined, "the legacy subagent-turn-budget entry is not returned");

		const progress = deliveredDeltas(host).filter((delta) => delta.kind === "progress");
		assert.equal(progress.length, 1, "the warning is delivered at turn_end, not at a later prompt");
		const payload = progress[0]?.payload as { source?: string; text?: string };
		assert.equal(payload.source, "subagent-turn-budget");
		assert.match(payload.text ?? "", /3 turns remain/i);

		await host.fire("turn_end", {
			outcome: "completed",
			toolResults: [{ id: "4" }],
			entries: [],
		});
		await host.fire("turn_end", {
			outcome: "completed",
			toolResults: [{ id: "5" }],
			entries: [],
		});
		const allProgress = deliveredDeltas(host).filter((delta) => delta.kind === "progress");
		assert.equal(allProgress.length, 2, "the final-turn warning also needs no new prompt");
		assert.match(((allProgress[1]?.payload as { text?: string })?.text ?? ""), /Final turn warning/i);
		await host.fire("turn_end", {
			outcome: "completed",
			toolResults: [{ id: "6" }],
			entries: [],
		});
		assert.equal(deliveredDeltas(host).filter((delta) => delta.kind === "progress").length, 2);
		assert.equal(
			host.messages.some((entry) => entry.message.customType === "subagent-turn-budget"),
			false,
		);
	});
});
