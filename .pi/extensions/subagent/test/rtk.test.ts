import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import orchestratorExtension from "../../orchestrator/index.ts";
import rtkExtension from "../../rtk.ts";
import { createFakeHost, type FakeHost, type FakeHostOptions } from "./fake-pi.ts";
import { withEnv } from "./helpers.ts";

type ExecResultLike = {
	stdout: string;
	stderr: string;
	code: number;
	killed: boolean;
	truncated: boolean;
};

type Exec = NonNullable<FakeHostOptions["exec"]>;

function execResult(overrides: Partial<ExecResultLike> = {}): ExecResultLike {
	return { stdout: "", stderr: "", code: 0, killed: false, truncated: false, ...overrides };
}

async function loadExtension(exec: Exec, options: Omit<FakeHostOptions, "exec"> = {}): Promise<FakeHost> {
	const host = createFakeHost({ ...options, exec });
	await rtkExtension(host.pi);
	await host.fire("session_start");
	return host;
}

function availableAndRewrite(rewrite: () => ExecResultLike | Promise<ExecResultLike>): Exec {
	return async (command, args) => {
		if (command !== "rtk") throw new Error(`unexpected command: ${command}`);
		if (args[0] === "--version") return execResult({ stdout: "rtk 0.25.0\n" });
		if (args[0] === "rewrite") return await rewrite();
		throw new Error(`unexpected rtk args: ${args.join(" ")}`);
	};
}

function consoleLog(mock: { mock: { calls: { arguments: unknown[] }[] } }): string {
	return mock.mock.calls.map((call) => call.arguments.map(String).join(" ")).join("\n");
}

test("unavailable when the version probe rejects: disabled, status reported, safe warning", async (t) => {
	const warn = t.mock.method(console, "warn", () => {});
	const secret = "secret-exec-token-123";
	const host = createFakeHost({
		exec: async () => {
			throw new Error(`spawn failed: ${secret}`);
		},
	});

	await rtkExtension(host.pi);
	await host.fire("session_start");

	assert.equal(host.handlers.get("tool_call")?.length ?? 0, 0);
	assert.deepEqual(host.execCalls.map(({ command, args }) => [command, ...args]), [["rtk", "--version"]]);
	assert.deepEqual(host.statuses.at(-1), {
		key: "rtk",
		text: "RTK disabled: rtk binary not found in PATH",
	});
	const logged = consoleLog(warn);
	assert.match(logged, /disabled/i);
	assert.ok(!logged.includes(secret), "warning must not echo the rejected exec error");
});

test("unavailable status is applied when session_start races the version probe", async (t) => {
	t.mock.method(console, "warn", () => {});
	let rejectProbe!: (error: Error) => void;
	const probe = new Promise<ExecResultLike>((_resolve, reject) => {
		rejectProbe = reject;
	});
	const host = createFakeHost({ exec: async () => probe });

	const loading = rtkExtension(host.pi);
	await host.fire("session_start");
	rejectProbe(new Error("probe failed"));
	await loading;

	assert.deepEqual(host.statuses, [{ key: "rtk", text: "RTK disabled: rtk binary not found in PATH" }]);
});

test("unavailable when the version probe exits nonzero or rtk is too old", async (t) => {
	t.mock.method(console, "warn", () => {});
	for (const [label, versionResult] of [
		["nonzero", execResult({ code: 1 })],
		["killed", execResult({ killed: true })],
		["too old", execResult({ stdout: "rtk 0.24.9\n" })],
	] as const) {
		const host = createFakeHost({
			exec: async () => versionResult,
		});
		await rtkExtension(host.pi);
		await host.fire("session_start");

		assert.equal(host.handlers.get("tool_call")?.length ?? 0, 0, label);
		assert.equal(host.execCalls.length, 1, label);
		assert.match(host.statuses.at(-1)?.text ?? "", /^RTK disabled:/, label);
	}
});

for (const code of [0, 3] as const) {
	test(`bash command rewrite exit code ${code} mutates the command`, async () => {
		const controller = new AbortController();
		const host = await loadExtension(
			availableAndRewrite(() => execResult({ code, stdout: "rtk git status\n" })),
			{ signal: controller.signal },
		);
		const event = { toolName: "bash", input: { command: "git status" } };

		await host.fire("tool_call", event);

		assert.equal(event.input.command, "rtk git status");
		assert.equal(host.execCalls.length, 2);
		const rewriteCall = host.execCalls[1];
		assert.equal(rewriteCall.command, "rtk");
		assert.deepEqual(rewriteCall.args, ["rewrite", "--", "git status"]);
		assert.equal(rewriteCall.options.timeout, 2000);
		assert.equal(rewriteCall.options.signal, controller.signal);
	});
}

for (const [label, rewriteResult] of [
	["no equivalent (exit 1)", execResult({ code: 1 })],
	["other exit code", execResult({ code: 2, stdout: "rtk git status\n" })],
	["killed", execResult({ code: 0, killed: true, stdout: "rtk git status\n" })],
	["blank stdout", execResult({ code: 0, stdout: " \n\t" })],
	["identical command", execResult({ code: 0, stdout: "git status" })],
] as const) {
	test(`bash command is left unchanged on ${label}`, async () => {
		const host = await loadExtension(availableAndRewrite(() => rewriteResult));
		const event = { toolName: "bash", input: { command: "git status" } };

		await host.fire("tool_call", event);

		assert.equal(event.input.command, "git status");
		assert.equal(host.execCalls.length, 2);
	});
}

test("RTK_DISABLED=1 skips the rewrite call", async () => {
	await withEnv({ RTK_DISABLED: "1" }, async () => {
		const host = await loadExtension(availableAndRewrite(() => execResult({ code: 0, stdout: "rtk git status\n" })));
		const event = { toolName: "bash", input: { command: "git status" } };

		await host.fire("tool_call", event);

		assert.equal(event.input.command, "git status");
		assert.equal(host.execCalls.length, 1);
		assert.deepEqual(host.execCalls[0].args, ["--version"]);
	});
});

test("commands already wrapped with rtk are skipped without probing rewrite", async () => {
	const host = await loadExtension(availableAndRewrite(() => execResult({ code: 0, stdout: "rtk something else\n" })));
	const event = { toolName: "bash", input: { command: "rtk git status" } };

	await host.fire("tool_call", event);

	assert.equal(event.input.command, "rtk git status");
	assert.equal(host.execCalls.length, 1);
});

test("non-bash tool calls and blank commands are ignored without probing rewrite", async () => {
	const host = await loadExtension(availableAndRewrite(() => execResult({ code: 0, stdout: "rtk changed\n" })));
	const readEvent = { toolName: "read", input: { path: "README.md" } };
	const blankEvent = { toolName: "bash", input: { command: "   \n" } };

	await host.fire("tool_call", readEvent);
	await host.fire("tool_call", blankEvent);

	assert.deepEqual(readEvent.input, { path: "README.md" });
	assert.equal(blankEvent.input.command, "   \n");
	assert.equal(host.execCalls.length, 1);
});

test("rewrite exec rejection fails open and logs neither the command nor the error", async (t) => {
	const warn = t.mock.method(console, "warn", () => {});
	const secret = "top-secret-command-token";
	const command = "git status --short";
	const host = await loadExtension(async (execName, args) => {
		if (execName !== "rtk") throw new Error("unexpected command");
		if (args[0] === "--version") return execResult({ stdout: "rtk 0.25.0\n" });
		throw new Error(`rewrite failed for ${args[2]} (${secret})`);
	});
	const event = { toolName: "bash", input: { command } };

	await host.fire("tool_call", event);

	assert.equal(event.input.command, command);
	assert.equal(host.execCalls.length, 2);
	const logged = consoleLog(warn);
	assert.match(logged, /passing through command/i);
	assert.ok(!logged.includes(secret), "warning must not echo the command or error");
	assert.ok(!logged.includes(command), "warning must not echo the command");
});

test("frozen bash input is skipped before invoking rtk rewrite", async () => {
	const host = await loadExtension(availableAndRewrite(() => execResult({ stdout: "rtk git status\n" })));
	const event = { toolName: "bash", input: Object.freeze({ command: "git status" }) };

	await host.fire("tool_call", event);

	assert.equal(event.input.command, "git status");
	assert.equal(host.execCalls.length, 1);
	assert.deepEqual(host.execCalls[0].args, ["--version"]);
});

for (const [label, stdout] of [
	["arbitrary command", "rm -rf /\n"],
	["different rtk command", "rtk rm -rf /\n"],
	["shell chain", "rtk git status && rm -rf /\n"],
	["extra argument", "rtk git status --ignored\n"],
	["multiline output", "rtk git status\nrm -rf /\n"],
] as const) {
	test(`arbitrary rewrite stdout is rejected: ${label}`, async () => {
		const host = await loadExtension(availableAndRewrite(() => execResult({ code: 0, stdout })));
		const event = { toolName: "bash", input: { command: "git status" } };

		await host.fire("tool_call", event);

		assert.equal(event.input.command, "git status");
		assert.equal(host.execCalls.length, 2);
	});
}

for (const command of [
	"git push origin dev",
	"git commit -m 'wip'",
	"rm -rf /tmp/x",
	"curl https://example.com",
	"git status && rm -rf /",
	"git status | sh",
	"git diff --output=/tmp/x",
	"git log --ext-diff",
	"git status --ignored",
	"git status --porcelain=v1",
	"git diff HEAD~1",
	"git diff --cached --stat",
	"git log --oneline -n 10",
	"git log -5 --oneline",
	"ls -la src",
	"ls --color=always src",
	"cat .env",
	"npm test",
	"ls; touch x",
]) {
	test(`restricted command is not sent to rtk: ${command}`, async () => {
		const host = await loadExtension(availableAndRewrite(() => execResult({ stdout: `${command}\n` })));
		const event = { toolName: "bash", input: { command } };

		await host.fire("tool_call", event);

		assert.equal(event.input.command, command);
		assert.equal(host.execCalls.length, 1);
		assert.deepEqual(host.execCalls[0].args, ["--version"]);
	});
}

for (const command of [
	"git status",
	"git status -sb",
	"git status --short",
	"git diff",
	"git diff --stat",
	"git diff --cached",
	"git log",
	"git log --oneline",
	"ls",
	"ls -la",
]) {
	test(`exact allowlisted command rewrites exactly: ${command}`, async () => {
		const host = await loadExtension(availableAndRewrite(() => execResult({ code: 0, stdout: `rtk ${command}\n` })));
		const event = { toolName: "bash", input: { command } };

		await host.fire("tool_call", event);

		assert.equal(event.input.command, `rtk ${command}`);
		assert.equal(host.execCalls.length, 2);
		assert.deepEqual(host.execCalls[1].args, ["rewrite", "--", command]);
	});
}

async function withIsolatedOrchestratorEnv<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
	const root = await mkdtemp(path.join(tmpdir(), "rtk-orchestrator-"));
	try {
		return await withEnv(
			{
				PI_CODING_AGENT_DIR: path.join(root, ".test-agent-dir"),
				PI_ALLOW_CAPABILITIES: undefined,
			},
			() => fn(root),
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

function createOrchestratedHost(cwd: string, exec: Exec): FakeHost {
	const branch: Record<string, unknown>[] = [];
	const host = createFakeHost({ sessionId: "rtk-test", cwd, hasUI: false, trusted: true, branch, exec });
	const origAppend = host.pi.appendEntry.bind(host.pi);
	host.pi.appendEntry = (customType: string, data?: unknown) => {
		origAppend(customType, data);
		branch.push({ type: "custom", id: `e-${branch.length}`, customType, data });
	};
	return host;
}

test("integration: orchestrator freeze before rtk skips rewrite and leaves policy intact", async () => {
	await withIsolatedOrchestratorEnv(async (cwd) => {
		const host = createOrchestratedHost(cwd, availableAndRewrite(() => execResult({ stdout: "rtk git status\n" })));
		orchestratorExtension(host.pi, { role: "parent" });
		await rtkExtension(host.pi);
		await host.fire("session_start", {});
		await host.fire("before_agent_start", { prompt: "!direct rtk freeze test" });
		const event = { toolName: "bash", input: { command: "git status" } };

		const result = await host.fire("tool_call", event);

		assert.equal(result, undefined);
		assert.equal(event.input.command, "git status");
		assert.equal(Object.isFrozen(event.input), true);
		assert.deepEqual(host.execCalls.map(({ command, args }) => [command, ...args]), [["rtk", "--version"]]);
	});
});

test("integration: package order rewrites read-only commands before orchestrator policy", async () => {
	await withIsolatedOrchestratorEnv(async (cwd) => {
		const host = createOrchestratedHost(cwd, availableAndRewrite(() => execResult({ stdout: "rtk git status\n" })));
		await rtkExtension(host.pi);
		orchestratorExtension(host.pi, { role: "parent" });
		await host.fire("session_start", {});
		await host.fire("before_agent_start", { prompt: "!direct rtk order test" });

		const readEvent = { toolName: "bash", input: { command: "git status" } };
		const readResult = await host.fire("tool_call", readEvent);
		assert.equal(readResult, undefined);
		assert.equal(readEvent.input.command, "rtk git status");
		assert.equal(Object.isFrozen(readEvent.input), true);
		assert.deepEqual(host.execCalls.map(({ command, args }) => [command, ...args]), [
			["rtk", "--version"],
			["rtk", "rewrite", "--", "git status"],
		]);

		const writeEvent = { toolName: "bash", input: { command: "git push origin dev" } };
		const writeResult = (await host.fire("tool_call", writeEvent)) as { block?: boolean; reason?: string } | undefined;
		assert.equal(writeResult?.block, true);
		assert.match(writeResult?.reason ?? "", /git:push/);
		assert.equal(writeEvent.input.command, "git push origin dev");
		assert.equal(host.execCalls.length, 2);

		const wrappedWriteEvent = { toolName: "bash", input: { command: "rtk git push origin dev" } };
		const wrappedWriteResult = (await host.fire("tool_call", wrappedWriteEvent)) as
			| { block?: boolean; reason?: string }
			| undefined;
		assert.equal(wrappedWriteResult?.block, true);
		assert.match(wrappedWriteResult?.reason ?? "", /git:push/);
		assert.equal(wrappedWriteEvent.input.command, "rtk git push origin dev");
		assert.equal(host.execCalls.length, 2);
	});
});
