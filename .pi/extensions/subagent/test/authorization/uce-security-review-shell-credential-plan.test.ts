import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

import orchestratorExtension from "../../../orchestrator/index.ts";
import {
	REJECTION_LOG_ENTRY_TYPE,
	WORKER_LAUNCH_ENV,
	resolveRepoPolicyContext,
	type WorkerLaunchRecord,
} from "../../../orchestrator/events.ts";
import { createSubagentExtension } from "../../index.ts";
import { createFakeHost, type FakeHost } from "../fake-pi.ts";
import { withEnv } from "../helpers.ts";

function blocked(value: unknown): value is { block: true; reason?: string } {
	return value !== null && typeof value === "object" && (value as { block?: unknown }).block === true;
}

function prepareHostPi(host: FakeHost, activeTools: string[]): void {
	Object.assign(host.pi, {
		getFlag: () => undefined,
		getActiveTools: () => activeTools,
		getThinkingLevel: () => "medium",
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
	});
}

async function fireToolCall(host: FakeHost, payload: Record<string, unknown>): Promise<unknown> {
	const event = { type: "tool_call", ...payload };
	let result: unknown;
	for (const handler of host.handlers.get("tool_call") ?? []) {
		const value = await handler(event, host.ctx);
		if (value !== undefined) result = value;
		if (blocked(value)) return value;
	}
	return result;
}

async function createParentHost(
	cwd: string,
	agentDir: string,
	options: {
		hasUI?: boolean;
		activeTools?: string[];
		select?: (title: string, index: number) => string | Promise<string | undefined> | undefined;
	} = {},
): Promise<{ host: FakeHost; prompts: string[] }> {
	const host = createFakeHost({
		sessionId: "session:uce-review-parent",
		sessionFile: path.join(agentDir, "parent.jsonl"),
		cwd,
		hasUI: options.hasUI ?? true,
		trusted: true,
	});
	prepareHostPi(host, options.activeTools ?? ["read", "bash", "edit", "write"]);
	const prompts: string[] = [];
	host.ctx.ui.select = async (title: string) => {
		prompts.push(title);
		return options.select ? await options.select(title, prompts.length - 1) : "Deny";
	};
	orchestratorExtension(host.pi, { role: "parent" });
	await host.fire("session_start", {});
	return { host, prompts };
}

async function createWorkerHost(cwd: string, launch: WorkerLaunchRecord): Promise<FakeHost> {
	const host = createFakeHost({
		sessionId: launch.runId,
		sessionFile: path.join(cwd, `worker-${launch.runId}.jsonl`),
		cwd,
		hasUI: true,
		trusted: true,
		mode: "rpc",
	});
	host.ctx.ui.select = async () => undefined;
	await withEnv(
		{
			PI_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_RPC: "1",
			PI_SUBAGENT_ROLE: launch.role,
			[WORKER_LAUNCH_ENV]: JSON.stringify(launch),
		},
		async () => {
			prepareHostPi(host, [...launch.tools]);
			createSubagentExtension({} as never)(host.pi);
			await host.fire("session_start", {});
		},
	);
	return host;
}

test("UCE security review shell analysis denies explicit review and disconnected worker bypasses before side effects", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-review-shell-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const { host, prompts } = await createParentHost(cwd, agentDir);
			const selected = await host.fire("input", { text: "/mode review", source: "interactive" });
			assert.deepEqual(selected, { action: "handled" });
			for (const [index, command] of ["cd . > review-cd.txt", "env", "cd /tmp > /tmp/uce-review-out"].entries()) {
				const result = await fireToolCall(host, {
					toolName: "bash",
					toolCallId: `call:review:${index}`,
					input: { command },
				});
				assert.ok(blocked(result), `explicit review must deny shell command ${command}`);
				if (command === "env") {
					assert.match(result.reason ?? "", /mode-denied|credential-store:(?:environment|read)|credential-denied/, command);
				} else {
					assert.match(result.reason ?? "", /mode-denied/, command);
					assert.match(result.reason ?? "", /source=mode/, command);
				}
			}
			assert.equal(prompts.length, 0, "explicit review denies shell before any approval prompt");

			const repo = resolveRepoPolicyContext(cwd);
			const launch: WorkerLaunchRecord = {
				parentSessionId: "session:uce-review-parent",
				workerId: "worker:uce-review",
				runId: "run:uce-review",
				taskId: "task:uce-review",
				repoId: repo.id,
				repoPolicyFile: repo.filePath,
				role: "coder",
				mode: "implement",
				tools: ["bash"],
				integrations: ["local", "git", "gh"],
				capabilityCeiling: [],
				policyVersion: 1,
				livePolicyChannel: true,
			};
			const worker = await createWorkerHost(cwd, launch);
			for (const [index, command] of ["cd . > worker-cd.txt", "pwd"].entries()) {
				const result = await fireToolCall(worker, {
					toolName: "bash",
					toolCallId: `call:worker:${index}`,
					input: { command },
				});
				assert.ok(blocked(result), `disconnected worker must deny shell command ${command}`);
				assert.match(result.reason ?? "", /worker-policy-unavailable/, command);
				assert.match(result.reason ?? "", /source=worker/, command);
			}
			const workerEnv = await fireToolCall(worker, {
				toolName: "bash",
				toolCallId: "call:worker:env",
				input: { command: "env" },
			});
			assert.ok(blocked(workerEnv), "disconnected worker must block env credential dump");
			assert.match(workerEnv.reason ?? "", /credential-store:(?:environment|read)/);
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE security review credential-file path aliases require approval through the production headless hook", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-review-credential-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const { host } = await createParentHost(cwd, agentDir, {
				hasUI: false,
				activeTools: ["read", "write", "edit", "bash"],
			});
			const cases = [
				["read", { path: ".env" }],
				["read", { path: "@.env" }],
				["read", { path: "auth.json" }],
				["read", { path: "@auth.json" }],
				["write", { path: "@.env", content: "synthetic" }],
				["write", { path: "@auth.json", content: "synthetic" }],
			] as const;
			for (const [index, [toolName, input]] of cases.entries()) {
				const result = await fireToolCall(host, {
					toolName,
					toolCallId: `call:credential:${index}`,
					input,
				});
				assert.ok(blocked(result), `${toolName} ${input.path} must not bypass credential approval`);
				assert.match(result.reason ?? "", /approval-required/, `${toolName} ${input.path}`);
				assert.match(result.reason ?? "", /Non-interactive mode/, `${toolName} ${input.path}`);
			}
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE security review plan authorization rejects SDK path aliases that resolve elsewhere", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-review-plan-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(path.join(cwd, "docs", "specs"), { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const { host, prompts } = await createParentHost(cwd, agentDir);
			const selected = await host.fire("input", {
				text: "/mode plan docs/specs/probe.md",
				source: "interactive",
			});
			assert.deepEqual(selected, { action: "handled" });
			for (const [index, candidate] of [
				"docs/specs/probe.md",
				"@docs/specs/probe.md",
				pathToFileURL(path.join(cwd, "docs", "specs", "probe.md")).href,
			].entries()) {
				const result = await fireToolCall(host, {
					toolName: "write",
					toolCallId: `call:plan:allowed:${index}`,
					input: { path: candidate, content: "plan\n" },
				});
				assert.equal(result, undefined, `exact artifact alias ${candidate} is writable`);
			}
			for (const [index, candidate] of [
				" docs/specs/probe.md",
				"docs/specs/probe.md ",
				"docs\\specs\\probe.md",
				" docs/specs/probe.md ",
			].entries()) {
				const result = await fireToolCall(host, {
					toolName: "write",
					toolCallId: `call:plan:denied:${index}`,
					input: { path: candidate, content: "synthetic" },
				});
				assert.ok(blocked(result), `alias ${JSON.stringify(candidate)} must deny before side effects`);
				assert.match(result.reason ?? "", /mode-denied/, JSON.stringify(candidate));
				assert.match(result.reason ?? "", /source=mode/, JSON.stringify(candidate));
			}
			assert.equal(prompts.length, 0, "plan ceiling denies aliases before any approval prompt");
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("UCE security review exported GH_REPO cannot reuse a local session grant", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "uce-review-gh-repo-"));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const answers = ["Allow for session", "Deny", "Deny"];
			const { host, prompts } = await createParentHost(cwd, agentDir, {
				activeTools: ["read", "bash", "edit", "write"],
				select: () => answers.shift() ?? "Deny",
			});
			const fire = (id: string, command: string) =>
				fireToolCall(host, { toolName: "bash", toolCallId: id, input: { command } });

			assert.equal(await fire("call:gh:local-1", "gh pr create --title local"), undefined);
			assert.equal(await fire("call:gh:local-2", "gh pr create --title local-2"), undefined);
			assert.equal(prompts.length, 1, "same-repo session grant is reused for the same exact scope");

			const exported = await fire(
				"call:gh:exported",
				"export GH_REPO=other/repo; gh pr create --title remote",
			);
			assert.ok(blocked(exported), "exported GH_REPO must request separate remote-repo approval");
			assert.match(exported.reason ?? "", /approval-denied/);
			assert.equal(prompts.length, 2);

			const inline = await fire(
				"call:gh:inline",
				"GH_REPO=other/repo gh pr create --title inline",
			);
			assert.ok(blocked(inline), "inline GH_REPO must request separate remote-repo approval");
			assert.equal(prompts.length, 3);

			const localRepo = resolveRepoPolicyContext(cwd).id;
			const visibleRejections = host.appended
				.filter((entry) => entry.customType === REJECTION_LOG_ENTRY_TYPE)
				.map((entry) => entry.data as Record<string, unknown>)
				.filter((record) => record.action === "visible");
			const remoteRejection = visibleRejections.findLast((record) =>
				String(record.repoId ?? "").includes("other/repo"),
			);
			assert.ok(remoteRejection, "remote rejection must record the remote repo scope");
			assert.notEqual(remoteRejection.repoId, localRepo);
		});
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
