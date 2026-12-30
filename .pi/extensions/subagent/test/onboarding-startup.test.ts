import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";

import { createDefaultDraft } from "../../onboarding/draft.ts";
import onboardingExtension from "../../onboarding/index.ts";
import { handleSessionStart, type OnboardingDeps } from "../../onboarding/flow.ts";
import { readOnboardingState, shouldPromptOnStartup } from "../../onboarding/state.ts";
import { createOnboardingDashboardComponent } from "../../onboarding/ui.ts";
import {
	createOnboardingHost,
	createTempWorkspace,
	key,
	model,
	readJson,
	writeJson,
} from "./onboarding-harness.ts";

const REPO_ROOT = path.resolve(new URL("../../../..", import.meta.url).pathname);

function setup(
	ws: ReturnType<typeof createTempWorkspace>,
	options: {
		now?: () => Date;
		env?: NodeJS.ProcessEnv;
		trusted?: boolean;
		cwd?: string;
		hostOptions?: Parameters<typeof createOnboardingHost>[0];
		models?: Record<string, unknown>[];
	} = {},
) {
	const deps: OnboardingDeps = {
		agentDir: () => ws.agentDir,
		env: options.env ?? {},
		now: options.now ?? (() => new Date("2026-01-01T00:00:00.000Z")),
		execImpl: async () => ({ code: 0, stdout: "", stderr: "" }),
	};
	const host = createOnboardingHost({
		cwd: options.cwd ?? ws.cwd,
		trusted: options.trusted ?? true,
		thinkingLevel: "medium",
		modelRegistry: {
			getAvailable: () => options.models ?? [model("anthropic", "claude-test", "Claude Test")],
		},
		...options.hostOptions,
	});
	onboardingExtension(host.host.pi, deps);
	return { host, deps };
}

function pendingState(installedAt = "2026-01-01T00:00:00.000Z") {
	return {
		schemaVersion: 1,
		installedAt,
		status: "pending",
		lastCompletedStep: null,
	};
}

test("no onboarding state file is silent on startup and status reports it without creating one", async () => {
	const ws = createTempWorkspace();
	try {
		const { host } = setup(ws);
		await host.host.fire("session_start", { reason: "startup" });
		assert.equal(host.selectCalls.length, 0);
		assert.equal(host.customCalls, 0);
		await host.host.runCommand("onboarding", "status");
		assert.ok(host.host.notifications.some((n) => /no state file/i.test(n.message)));
		assert.equal(readOnboardingState(ws.agentDir).exists, false);
	} finally {
		ws.cleanup();
	}
});

test("startup exclusions: non-TUI, CI, subagent/worker environments, configured users, completed, dismissed, and invalid state stay silent", async () => {
	const ws = createTempWorkspace();
	try {
		// Non-TUI.
		writeJson(path.join(ws.agentDir, "onboarding.json"), pendingState());
		let setupResult = setup(ws, { hostOptions: { mode: "print", hasUI: false } });
		await setupResult.host.host.fire("session_start", { reason: "startup" });
		assert.equal(setupResult.host.selectCalls.length, 0);

		// CI / subagent / worker.
		for (const env of [
			{ CI: "true" },
			{ PI_SUBAGENT_CHILD: "1" },
			{ PI_TMUX_SUBAGENT_CHILD: "1" },
			{ PI_ORCHESTRATOR_ROLE: "worker" },
			{ PI_SUBAGENT_ROLE: "coder" },
			{ PI_ONBOARDING_DISABLED: "1" },
		]) {
			setupResult = setup(ws, { env });
			await setupResult.host.host.fire("session_start", { reason: "startup" });
			assert.equal(setupResult.host.selectCalls.length, 0, `excluded env ${JSON.stringify(env)}`);
		}

		// Configured user with pending state but existing model defaults and no progress.
		writeJson(path.join(ws.agentDir, "settings.json"), {
			defaultProvider: "anthropic",
			defaultModel: "already-configured",
		});
		setupResult = setup(ws);
		await setupResult.host.host.fire("session_start", { reason: "startup" });
		assert.equal(setupResult.host.selectCalls.length, 0);

		// Completed and dismissed states never prompt.
		for (const status of ["completed", "dismissed"] as const) {
			writeJson(path.join(ws.agentDir, "onboarding.json"), {
				...pendingState(),
				status,
				...(status === "completed" ? { completedAt: "2026-01-01T01:00:00.000Z" } : { dismissedAt: "2026-01-01T01:00:00.000Z" }),
			});
			setupResult = setup(ws);
			await setupResult.host.host.fire("session_start", { reason: "startup" });
			assert.equal(setupResult.host.selectCalls.length, 0, `${status} must not re-prompt`);
		}

		// Invalid state file is silent on startup.
		writeJson(path.join(ws.agentDir, "onboarding.json"), { schemaVersion: 99, status: "pending" });
		setupResult = setup(ws);
		await setupResult.host.host.fire("session_start", { reason: "startup" });
		assert.equal(setupResult.host.selectCalls.length, 0);
		assert.equal(readOnboardingState(ws.agentDir).state, undefined);
		assert.match(readOnboardingState(ws.agentDir).error ?? "", /schemaVersion/);

		// Non-startup session reasons do not prompt.
		writeJson(path.join(ws.agentDir, "onboarding.json"), pendingState());
		setupResult = setup(ws);
		await setupResult.host.host.fire("session_start", { reason: "reload" });
		assert.equal(setupResult.host.selectCalls.length, 0);
	} finally {
		ws.cleanup();
	}
});

test("startup reminder honours remind-later cooldown and skip disables future prompts", async () => {
	const ws = createTempWorkspace();
	try {
		writeJson(path.join(ws.agentDir, "onboarding.json"), pendingState());
		let now = new Date("2026-01-01T00:00:00.000Z");
		const { host } = setup(ws, { now: () => now });
		host.selectAnswers.push("Remind me later");
		await host.host.fire("session_start", { reason: "startup" });
		assert.equal(host.selectCalls.length, 1);
		assert.deepEqual(host.selectCalls[0]!.options, ["Start onboarding", "Remind me later", "Skip onboarding"]);
		let state = readOnboardingState(ws.agentDir).state!;
		assert.equal(state.status, "pending");
		assert.equal(state.lastPromptedAt, "2026-01-01T00:00:00.000Z");
		assert.equal(state.promptCount, 1);

		// Within cooldown: silent.
		now = new Date("2026-01-01T01:00:00.000Z");
		await host.host.fire("session_start", { reason: "startup" });
		assert.equal(host.selectCalls.length, 1);

		// After cooldown: prompts again; skip dismisses permanently.
		now = new Date("2026-01-02T01:00:00.000Z");
		host.selectAnswers.push("Skip onboarding");
		await host.host.fire("session_start", { reason: "startup" });
		assert.equal(host.selectCalls.length, 2);
		state = readOnboardingState(ws.agentDir).state!;
		assert.equal(state.status, "dismissed");
		assert.equal(state.dismissedAt, "2026-01-02T01:00:00.000Z");
		assert.equal(state.lastPromptedAt, undefined);

		now = new Date("2026-02-01T00:00:00.000Z");
		await host.host.fire("session_start", { reason: "startup" });
		assert.equal(host.selectCalls.length, 2);
	} finally {
		ws.cleanup();
	}
});

test("startup happy path: Start onboarding opens the TUI dashboard, applies a model, asks confirmation, creates backups, and completes", async () => {
	const ws = createTempWorkspace();
	try {
		writeJson(path.join(ws.agentDir, "settings.json"), { theme: "dark" });
		writeJson(path.join(ws.agentDir, "onboarding.json"), pendingState());
		const { host } = setup(ws);
		host.selectAnswers.push("Start onboarding");
		host.confirmAnswers.push(true);
		const renders: string[][] = [];
		host.queueKeyDriver(
			[
				key("enter"), // welcome -> quick
				key("enter"), // scope -> global
				key("down"), // move to first available model
				key("enter"), // select model
				key("enter"), // thinking -> keep
				key("enter"), // delegation -> keep
				key("enter"), // review -> apply
			],
			(lines) => renders.push(lines),
		);
		await host.host.fire("session_start", { reason: "startup" });
		assert.equal(host.selectCalls.length, 1);
		assert.equal(host.confirmCalls.length, 1);
		assert.match(host.confirmCalls[0]!.message, /Apply these changes/);
		assert.match(host.confirmCalls[0]!.message, /\/reload/);
		assert.match(host.confirmCalls[0]!.message, /trusted project/i);
		assert.ok(renders.some((lines) => lines.some((line) => line.includes("Pi onboarding"))));
		assert.ok(renders.some((lines) => lines.some((line) => line.includes("Review changes"))));

		const settings = readJson(path.join(ws.agentDir, "settings.json"));
		assert.equal(settings.theme, "dark");
		assert.equal(settings.defaultProvider, "anthropic");
		assert.equal(settings.defaultModel, "claude-test");
		const state = readOnboardingState(ws.agentDir).state!;
		assert.equal(state.status, "completed");
		assert.equal(state.lastCompletedStep, "review");
		assert.ok(state.completedAt);

		// No re-prompt after completion.
		const second = setup(ws);
		await second.host.host.fire("session_start", { reason: "startup" });
		assert.equal(second.host.selectCalls.length, 0);
	} finally {
		ws.cleanup();
	}
});

test("cancelling the dashboard persists in-progress progress and the next startup offers Resume at the interrupted step", async () => {
	const ws = createTempWorkspace();
	try {
		writeJson(path.join(ws.agentDir, "onboarding.json"), pendingState());
		let now = new Date("2026-01-01T00:00:00.000Z");
		const first = setup(ws, { now: () => now });
		first.host.selectAnswers.push("Start onboarding");
		first.host.queueKeyDriver([key("enter"), key("escape")]); // quick welcome -> scope, then quit
		await first.host.host.fire("session_start", { reason: "startup" });
		const paused = readOnboardingState(ws.agentDir).state!;
		assert.equal(paused.status, "in_progress");
		assert.equal(paused.lastCompletedStep, "welcome");
		assert.equal(paused.progress?.mode, "quick");
		assert.equal(paused.lastPromptedAt, undefined, "interrupted guide resumes without cooldown");
		assert.equal(paused.startedAt, "2026-01-01T00:00:00.000Z");

		// Immediate next startup prompts with Resume, not Start.
		now = new Date("2026-01-01T00:05:00.000Z");
		const second = setup(ws, { now: () => now });
		second.host.selectAnswers.push("Resume onboarding");
		second.host.confirmAnswers.push(true);
		second.host.queueKeyDriver([
			key("enter"), // scope -> global (resume starts at scope)
			key("enter"), // model -> keep
			key("enter"), // thinking -> keep
			key("enter"), // delegation -> keep
			key("enter"), // review -> apply (no changes)
		]);
		await second.host.host.fire("session_start", { reason: "startup" });
		assert.equal(second.host.selectCalls.length, 1);
		const resumedChoices = second.host.selectCalls[0]!.options;
		assert.equal(resumedChoices[0], "Resume onboarding");
		const completed = readOnboardingState(ws.agentDir).state!;
		assert.equal(completed.status, "completed");
		assert.equal(completed.lastCompletedStep, "review");
	} finally {
		ws.cleanup();
	}
});

test("safe progress persistence never writes raw integration secrets", async () => {
	const ws = createTempWorkspace();
	try {
		const secret = "brave-super-secret-value-12345";
		writeJson(path.join(ws.agentDir, "onboarding.json"), pendingState());
		const { host } = setup(ws, { env: { BRAVE_API_KEY: secret } });
		host.selectAnswers.push("Start onboarding");
		host.selectAnswers.push("Run local check", "Done");
		host.queueKeyDriver([
			key("down"), // welcome: advanced
			key("enter"),
			key("enter"), // scope
			key("down"),
			key("enter"), // model
			key("enter"), // thinking
			key("enter"), // delegation
			"s", // skip roles -> integrations
			key("down"),
			key("down"), // github -> jira -> brave
			key("enter"), // integration action -> handler runs native flow then reopens
		]);
		host.queueKeyDriver(["s", "q"]); // skip integrations, then pause
		await host.host.fire("session_start", { reason: "startup" });
		const rawState = readFileSync(path.join(ws.agentDir, "onboarding.json"), "utf8");
		assert.ok(!rawState.includes(secret), "onboarding.json must not contain the raw secret value");
		const state = readOnboardingState(ws.agentDir).state!;
		assert.equal(state.status, "in_progress");
		const draft = state.progress?.draft as Record<string, any> | undefined;
		assert.equal(draft?.integrationResults?.brave?.status, "configured");
		assert.match(String(draft?.integrationResults?.brave?.summary), /BRAVE_API_KEY/);
	} finally {
		ws.cleanup();
	}
});

test("shouldPromptOnStartup pure decisions cover cooldown and environment", () => {
	const baseRead = {
		path: "/tmp/x/onboarding.json",
		exists: true,
		state: {
			schemaVersion: 1 as const,
			installedAt: "2026-01-01T00:00:00.000Z",
			status: "pending" as const,
			lastCompletedStep: null,
			lastPromptedAt: "2026-01-01T00:00:00.000Z",
		},
	};
	assert.equal(
		shouldPromptOnStartup({
			stateRead: baseRead,
			mode: "tui",
			env: {},
			now: new Date("2026-01-01T01:00:00.000Z"),
			cooldownMs: 24 * 60 * 60 * 1000,
		}).reason,
		"cooldown",
	);
	assert.equal(
		shouldPromptOnStartup({
			stateRead: baseRead,
			mode: "tui",
			env: {},
			now: new Date("2026-01-02T01:00:00.000Z"),
			cooldownMs: 24 * 60 * 60 * 1000,
		}).prompt,
		true,
	);
	assert.equal(
		shouldPromptOnStartup({ stateRead: baseRead, mode: "tui", env: { CI: "true" } }).reason,
		"excluded-environment",
	);
});

function createBootstrapSandbox(agentDir: string): {
	script: string;
	checkout: string;
	fakeBin: string;
	home: string;
	env: NodeJS.ProcessEnv;
	cleanup: () => void;
} {
	const root = mkdtempSync(path.join(tmpdir(), "onboarding-bootstrap-marker-"));
	const home = path.join(root, "home");
	const checkout = path.join(root, "checkout");
	const fakeBin = path.join(root, "fake-bin");
	mkdirSync(home, { recursive: true });
	mkdirSync(path.join(checkout, "scripts"), { recursive: true });
	mkdirSync(fakeBin, { recursive: true });
	const script = path.join(checkout, "scripts", "bootstrap.sh");
	copyFileSync(path.join(REPO_ROOT, "scripts/bootstrap.sh"), script);
	chmodSync(script, 0o755);
	writeFileSync(
		path.join(checkout, "package.json"),
		`${JSON.stringify({ name: "advanced-harness-engineering", version: "5.0.0", private: true, type: "module" })}\n`,
	);
	const fakePi = path.join(fakeBin, "pi");
	writeFileSync(
		fakePi,
		`#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then printf 'pi 1.2.3\\n'; exit 0; fi
if [ "\${1:-}" = "install" ]; then
  mkdir -p "\${PI_CODING_AGENT_DIR:?}"
  printf '{"packages":["%s"]}\\n' "\${2:-}" > "$PI_CODING_AGENT_DIR/settings.json"
  exit 0
fi
exit 0
`,
	);
	chmodSync(fakePi, 0o755);
	const env: NodeJS.ProcessEnv = {
		...process.env,
		HOME: home,
		USERPROFILE: home,
		PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
		PI_CODING_AGENT_DIR: agentDir,
		SHELL: "/bin/bash",
	};
	for (const keyName of ["DEVCONTAINER", "REMOTE_CONTAINERS", "CODESPACES", "WSL_DISTRO_NAME", "WSL_INTEROP"]) {
		delete env[keyName];
	}
	return {
		script,
		checkout,
		fakeBin,
		home,
		env,
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}

test("real bootstrap marker is consumed by startup and interrupted progress resumes at the right step", async () => {
	const ws = createTempWorkspace();
	const sandbox = createBootstrapSandbox(ws.agentDir);
	try {
		const result = spawnSync("bash", [sandbox.script, "--agent-dir", ws.agentDir], {
			encoding: "utf8",
			input: "y\n",
			env: sandbox.env,
		});
		assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
		const markerPath = path.join(ws.agentDir, "onboarding.json");
		assert.ok(existsSync(markerPath), "fresh verified install must create the marker");
		assert.equal(statSync(markerPath).mode & 0o777, 0o600);
		const markerRaw = readFileSync(markerPath, "utf8");
		const marker = JSON.parse(markerRaw) as Record<string, unknown>;
		assert.deepEqual(Object.keys(marker).sort(), ["installedAt", "lastCompletedStep", "schemaVersion", "status"]);
		assert.equal(marker.schemaVersion, 1);
		assert.equal(marker.status, "pending");
		assert.equal(marker.lastCompletedStep, null);
		assert.equal(readOnboardingState(ws.agentDir).state?.status, "pending");

		const first = setup(ws, { now: () => new Date("2026-01-01T00:00:00Z") });
		first.host.selectAnswers.push("Start onboarding");
		first.host.queueKeyDriver([
			key("enter"), // quick welcome -> scope
			key("escape"), // pause at scope
		]);
		await first.host.host.fire("session_start", { reason: "startup" });
		assert.equal(first.host.selectCalls.length, 1);
		assert.deepEqual(first.host.selectCalls[0]!.options, [
			"Start onboarding",
			"Remind me later",
			"Skip onboarding",
		]);
		const paused = readOnboardingState(ws.agentDir).state!;
		assert.equal(paused.status, "in_progress");
		assert.equal(paused.lastCompletedStep, "welcome");
		assert.equal(paused.progress?.mode, "quick");
		assert.equal(paused.progress?.draft && (paused.progress.draft as any).mode, "quick");

		// A restart immediately resumes without waiting for the reminder cooldown.
		const second = setup(ws, { now: () => new Date("2026-01-01T00:05:00Z") });
		second.host.selectAnswers.push("Resume onboarding");
		const renders: string[][] = [];
		second.host.queueKeyDriver([key("escape")], (lines) => renders.push(lines));
		await second.host.host.fire("session_start", { reason: "startup" });
		assert.equal(second.host.selectCalls.length, 1);
		assert.equal(second.host.selectCalls[0]!.options[0], "Resume onboarding");
		assert.ok(renders.some((lines) => lines.some((line) => line.includes("Configuration scope"))));
		assert.equal(readOnboardingState(ws.agentDir).state!.startedAt, "2026-01-01T00:00:00.000Z");
	} finally {
		sandbox.cleanup();
		ws.cleanup();
	}
});

test("manifest and discovery expose one onboarding command with completions and one startup handler", () => {
	const ws = createTempWorkspace();
	try {
		const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
			pi?: { extensions?: string[] };
		};
		const entry = ".pi/extensions/onboarding/index.ts";
		assert.equal((pkg.pi?.extensions ?? []).filter((item) => item === entry).length, 1);
		assert.ok(existsSync(path.join(REPO_ROOT, entry)));

		const { host } = setup(ws);
		assert.equal(host.host.commandOrder.filter((name) => name === "onboarding").length, 1);
		assert.equal(host.host.handlers.get("session_start")?.length, 1);
		const command = host.host.commands.get("onboarding") as {
			getArgumentCompletions?: (prefix: string) => { value: string }[] | null;
		};
		assert.deepEqual(
			command.getArgumentCompletions?.("")?.map((item) => item.value),
			["status", "doctor", "models", "delegation", "integrations", "preferences", "first-task"],
		);
		assert.deepEqual(
			command.getArgumentCompletions?.("mod")?.map((item) => item.value),
			["models"],
		);
		assert.equal(command.getArgumentCompletions?.("bogus"), null);
	} finally {
		ws.cleanup();
	}
});

test("command routing opens the dashboard on empty args, dispatches each subcommand directly, and rejects unknown args without mutation", async () => {
	const ws = createTempWorkspace();
	try {
		// Empty args in a TUI open the dashboard (never a native selector here).
		const empty = setup(ws);
		empty.host.queueCustom(() => undefined);
		await empty.host.host.runCommand("onboarding", "");
		assert.equal(empty.host.customCalls, 1);
		assert.equal(empty.host.selectCalls.length, 0);
		assert.equal(existsSync(path.join(ws.agentDir, "settings.json")), false);
		assert.equal(existsSync(path.join(ws.agentDir, "orchestrator-delegation.json")), false);

		const cases: {
			command: string;
			answers?: string[];
			notification?: RegExp;
			prompt?: RegExp;
			selects: number;
		}[] = [
			{ command: "status", notification: /Pi onboarding state/, selects: 0 },
			{ command: "doctor", notification: /Pi onboarding doctor/, selects: 0 },
			{ command: "models", answers: ["Cancel"], prompt: /scope/i, selects: 1 },
			{ command: "delegation", answers: ["Cancel"], prompt: /scope/i, selects: 1 },
			{ command: "preferences", answers: ["Cancel"], prompt: /scope/i, selects: 1 },
			{
				command: "integrations",
				answers: ["Done"],
				prompt: /Integration checks/,
				notification: /Integration status/,
				selects: 1,
			},
		];
		for (const entry of cases) {
			const current = setup(ws);
			for (const answer of entry.answers ?? []) current.host.selectAnswers.push(answer);
			await current.host.host.runCommand("onboarding", entry.command);
			assert.equal(current.host.customCalls, 0, `${entry.command} must not open the dashboard`);
			assert.equal(current.host.selectCalls.length, entry.selects, `${entry.command} select dispatch count`);
			if (entry.prompt) {
				assert.match(current.host.selectCalls[0]!.title, entry.prompt, `${entry.command} prompt dispatch`);
			}
			if (entry.notification) {
				assert.ok(
					current.host.host.notifications.some((item) => entry.notification!.test(item.message)),
					`${entry.command} expected notification ${entry.notification}`,
				);
			}
		}

		const beforeUnknown = readdirSync(ws.agentDir)
			.sort()
			.map((name) => [name, readFileSync(path.join(ws.agentDir, name), "utf8")]);
		const unknown = setup(ws);
		await unknown.host.host.runCommand("onboarding", "bogus");
		assert.equal(unknown.host.customCalls, 0);
		assert.equal(unknown.host.selectCalls.length, 0);
		const unknownMessage = unknown.host.host.notifications.map((item) => item.message).join("\n");
		assert.match(unknownMessage, /Unknown \/onboarding subcommand "bogus"/);
		assert.match(unknownMessage, /Usage: \/onboarding \[status\|doctor\|models\|delegation\|integrations\|preferences\]/);
		const afterUnknown = readdirSync(ws.agentDir)
			.sort()
			.map((name) => [name, readFileSync(path.join(ws.agentDir, name), "utf8")]);
		assert.deepEqual(afterUnknown, beforeUnknown, "unknown subcommand must not mutate onboarding state or config");
	} finally {
		ws.cleanup();
	}
});

test("terminal-only onboarding controls never open in RPC (hasUI true), print, or JSON modes", async () => {
	const ws = createTempWorkspace();
	try {
		const commands = ["", "models", "delegation", "preferences", "integrations"];
		for (const mode of ["rpc", "print", "json"] as const) {
			for (const command of commands) {
				const current = setup(ws, {
					hostOptions: { mode, hasUI: mode === "rpc" },
				});
				await current.host.host.runCommand("onboarding", command);
				assert.equal(
					current.host.customCalls,
					0,
					`${mode}/${command || "empty"} must not open the dashboard`,
				);
				assert.equal(
					current.host.selectCalls.length,
					0,
					`${mode}/${command || "empty"} must not open native select`,
				);
				assert.equal(current.host.confirmCalls.length, 0);
				assert.ok(current.host.host.notifications.length > 0, `${mode}/${command || "empty"} notifies instead`);
				if (command === "" && mode === "rpc") {
					assert.match(current.host.host.notifications[0]!.message, /Usage: \/onboarding/);
				}
			}
		}
		// Read-only diagnostics remain available outside the TUI.
		const rpcStatus = setup(ws, { hostOptions: { mode: "rpc", hasUI: true } });
		await rpcStatus.host.host.runCommand("onboarding", "status");
		assert.ok(rpcStatus.host.host.notifications.some((item) => /Pi onboarding state/.test(item.message)));
		await rpcStatus.host.host.runCommand("onboarding", "doctor");
		assert.ok(rpcStatus.host.host.notifications.some((item) => /Pi onboarding doctor/.test(item.message)));
	} finally {
		ws.cleanup();
	}
});

test("closing the invitation defers without dismissing, duplicate startup events prompt once, and RPC with hasUI true stays silent", async () => {
	const ws = createTempWorkspace();
	try {
		writeJson(path.join(ws.agentDir, "onboarding.json"), pendingState());
		let now = new Date("2026-01-01T00:00:00.000Z");
		const { host } = setup(ws, { now: () => now });

		host.selectAnswers.push(undefined);
		await host.host.fire("session_start", { reason: "startup" });
		assert.equal(host.selectCalls.length, 1);
		let state = readOnboardingState(ws.agentDir).state!;
		assert.equal(state.status, "pending");
		assert.equal(state.lastPromptedAt, "2026-01-01T00:00:00.000Z");
		assert.equal(state.promptCount, 1);
		assert.equal(state.dismissedAt, undefined);

		now = new Date("2026-01-01T12:00:00.000Z");
		await host.host.fire("session_start", { reason: "startup" });
		assert.equal(host.selectCalls.length, 1, "closing must still respect the cooldown");

		// Advance past the cooldown and deliver two concurrent identical startup events.
		now = new Date("2026-01-02T00:00:00.000Z");
		host.selectAnswers.push("Remind me later");
		await Promise.all([
			host.host.fire("session_start", { reason: "startup" }),
			host.host.fire("session_start", { reason: "startup" }),
		]);
		assert.equal(host.selectCalls.length, 2, "duplicate events must not stack invitations");
		state = readOnboardingState(ws.agentDir).state!;
		assert.equal(state.promptCount, 2);

		const rpc = setup(ws, { hostOptions: { mode: "rpc", hasUI: true } });
		writeJson(path.join(ws.agentDir, "onboarding.json"), pendingState());
		await rpc.host.host.fire("session_start", { reason: "startup" });
		assert.equal(rpc.host.selectCalls.length, 0, "RPC has UI but is not the terminal TUI");
	} finally {
		ws.cleanup();
	}
});

test("Skip and completion silence startup invitations but manual /onboarding remains available", async () => {
	const ws = createTempWorkspace();
	try {
		writeJson(path.join(ws.agentDir, "onboarding.json"), pendingState());
		const skipped = setup(ws);
		skipped.host.selectAnswers.push("Skip onboarding");
		await skipped.host.host.fire("session_start", { reason: "startup" });
		assert.equal(readOnboardingState(ws.agentDir).state?.status, "dismissed");

		await skipped.host.host.fire("session_start", { reason: "startup" });
		assert.equal(skipped.host.selectCalls.length, 1, "dismissed users are not invited again");

		// Manual access still opens the dashboard after dismissal.
		skipped.host.queueCustom(() => undefined);
		await skipped.host.host.runCommand("onboarding", "");
		assert.equal(skipped.host.customCalls, 1);
	} finally {
		ws.cleanup();
	}
});

test("malformed progress in onboarding state is rejected and suppresses startup", async () => {
	const ws = createTempWorkspace();
	try {
		writeJson(path.join(ws.agentDir, "onboarding.json"), {
			...pendingState(),
			progress: { mode: "quick", draft: [] },
		});
		const read = readOnboardingState(ws.agentDir);
		assert.equal(read.exists, true);
		assert.equal(read.state, undefined);
		assert.match(read.error ?? "", /progress\.draft/);
		const { host } = setup(ws);
		await host.host.fire("session_start", { reason: "startup" });
		assert.equal(host.selectCalls.length, 0);
	} finally {
		ws.cleanup();
	}
});

test("trust isolation: untrusted projects get no project scope, no project writes, and cannot apply a saved project-scope draft", async () => {
	const ws = createTempWorkspace();
	try {
		writeJson(path.join(ws.agentDir, "onboarding.json"), pendingState());
		const untrusted = setup(ws, { trusted: false });
		await untrusted.host.host.runCommand("onboarding", "models");
		assert.equal(untrusted.host.selectCalls.length, 1);
		const scopeOptions = untrusted.host.selectCalls[0]!.options;
		assert.ok(scopeOptions.some((option) => option.startsWith("Global agent dir")));
		assert.ok(scopeOptions.includes("Cancel"));
		assert.equal(scopeOptions.some((option) => option.includes("Project overrides")), false);
		assert.equal(existsSync(path.join(ws.cwd, ".pi")), false);

		// A project-scope draft saved while trusted cannot write after trust is revoked.
		writeJson(path.join(ws.agentDir, "onboarding.json"), {
			schemaVersion: 1,
			installedAt: "2026-01-01T00:00:00.000Z",
			status: "in_progress",
			lastCompletedStep: "guide",
			progress: {
				mode: "advanced",
				scope: "project",
				projectRoot: ws.cwd,
				lastStep: "guide",
				lastCompletedStep: "guide",
				draft: {
					mode: "advanced",
					scope: "project",
					model: { kind: "model", provider: "anthropic", model: "claude-test" },
					thinking: "keep",
					delegationMode: "keep",
					roles: {},
					preferences: {},
					integrationResults: {},
				},
			},
		});
		const resumed = setup(ws, { trusted: false });
		resumed.host.selectAnswers.push("Resume onboarding");
		await resumed.host.host.fire("session_start", { reason: "startup" });
		assert.equal(resumed.host.selectCalls.length, 1);
		assert.equal(resumed.host.customCalls, 0, "a saved project-scope draft must not open for an untrusted project");
		assert.ok(
			resumed.host.host.notifications.some((item) => /Project overrides require a trusted project/i.test(item.message)),
		);
		assert.equal(existsSync(path.join(ws.cwd, ".pi")), false);
		assert.equal(readOnboardingState(ws.agentDir).state?.status, "in_progress");
	} finally {
		ws.cleanup();
	}
});

test("per-project progress isolation keeps drafts resumable without carrying another project's draft or raw secrets", async () => {
	const ws = createTempWorkspace();
	try {
		const projectB = path.join(ws.root, "project-b");
		mkdirSync(projectB, { recursive: true });
		writeJson(path.join(ws.agentDir, "onboarding.json"), pendingState());
		const secret = "brave-project-secret-987654";
		const first = setup(ws, { env: { BRAVE_API_KEY: secret } });
		first.host.selectAnswers.push("Start onboarding");
		first.host.queueKeyDriver([
			key("enter"), // quick welcome -> scope
			key("enter"), // scope -> model
			key("down"), // keep -> first available model
			key("enter"), // select model -> thinking
			key("escape"), // pause at thinking
		]);
		await first.host.host.fire("session_start", { reason: "startup" });
		let state = readOnboardingState(ws.agentDir).state!;
		assert.equal(state.status, "in_progress");
		assert.equal(state.progress?.projectRoot, ws.cwd);
		assert.equal(state.progressByProject?.[ws.cwd]?.projectRoot, ws.cwd);
		assert.equal((state.progressByProject?.[ws.cwd]?.draft as any)?.model?.model, "claude-test");

		// Project B starts fresh: no A draft, no A resume step, new isolated entry.
		const second = setup(ws, { cwd: projectB });
		second.host.selectAnswers.push("Start onboarding");
		const rendersB: string[][] = [];
		second.host.queueKeyDriver([key("escape")], (lines) => rendersB.push(lines));
		await second.host.host.fire("session_start", { reason: "startup" });
		assert.equal(second.host.selectCalls[0]!.options[0], "Start onboarding", "project B must not offer A's resume");
		assert.ok(rendersB.some((lines) => lines.some((line) => line.includes("Welcome to Pi onboarding"))));
		state = readOnboardingState(ws.agentDir).state!;
		assert.equal(state.progress?.projectRoot, projectB);
		assert.equal((state.progressByProject?.[ws.cwd]?.draft as any)?.model?.model, "claude-test");
		assert.equal((state.progressByProject?.[projectB]?.draft as any)?.model?.kind, "keep");

		// Returning to project A resumes its own saved step and draft.
		const third = setup(ws);
		third.host.selectAnswers.push("Resume onboarding");
		const rendersA: string[][] = [];
		third.host.queueKeyDriver([key("escape")], (lines) => rendersA.push(lines));
		await third.host.host.fire("session_start", { reason: "startup" });
		assert.equal(third.host.selectCalls[0]!.options[0], "Resume onboarding");
		assert.ok(rendersA.some((lines) => lines.some((line) => line.includes("Main thinking level"))));
		const raw = readFileSync(path.join(ws.agentDir, "onboarding.json"), "utf8");
		assert.ok(!raw.includes(secret), "no raw draft secrets in per-project state");
	} finally {
		ws.cleanup();
	}
});

test("required health failures block completion while preserving progress; stale registry after confirmation refuses apply", async () => {
	const ws = createTempWorkspace();
	try {
		writeJson(path.join(ws.agentDir, "onboarding.json"), pendingState());
		const blocked = setup(ws, { models: [] });
		blocked.host.selectAnswers.push("Start onboarding");
		blocked.host.confirmAnswers.push(true);
		blocked.host.queueKeyDriver([
			key("enter"), // welcome -> scope
			key("enter"), // scope -> model
			key("enter"), // keep model
			key("enter"), // thinking keep
			key("enter"), // delegation keep
			key("enter"), // review apply
		]);
		await blocked.host.host.fire("session_start", { reason: "startup" });
		const blockedState = readOnboardingState(ws.agentDir).state!;
		assert.notEqual(blockedState.status, "completed");
		assert.equal(blockedState.completedAt, undefined);
		const blockedMessages = blocked.host.host.notifications.map((item) => item.message).join("\n");
		assert.match(blockedMessages, /no available models were detected/);
		assert.match(blockedMessages, /fix: /);
		assert.equal(existsSync(path.join(ws.agentDir, "settings.json")), false);

		// Registry empties between preview confirmation and apply: reject, no completion.
		const staleWs = createTempWorkspace();
		try {
			let available = [model("anthropic", "claude-test", "Claude Test")];
			const stale = setup(staleWs, { models: available });
			(stale.host.host.ctx as any).modelRegistry = { getAvailable: () => available };
			writeJson(path.join(staleWs.agentDir, "onboarding.json"), pendingState());
			stale.host.selectAnswers.push("Start onboarding");
			const originalConfirm = (stale.host.host.ctx as any).ui.confirm;
			(stale.host.host.ctx as any).ui.confirm = async (...args: any[]) => {
				available = [];
				return originalConfirm.apply((stale.host.host.ctx as any).ui, args);
			};
			stale.host.confirmAnswers.push(true);
			stale.host.queueKeyDriver([
				key("enter"), // welcome -> scope
				key("enter"), // scope -> model
				key("down"), // keep -> model
				key("enter"), // select model
				key("enter"), // thinking keep
				key("enter"), // delegation keep
				key("enter"), // review apply
			]);
			await stale.host.host.fire("session_start", { reason: "startup" });
			assert.equal(existsSync(path.join(staleWs.agentDir, "settings.json")), false);
			assert.notEqual(readOnboardingState(staleWs.agentDir).state?.status, "completed");
			const staleMessages = stale.host.host.notifications.map((item) => item.message).join("\n");
			assert.match(staleMessages, /model registry changed after preview/);
			assert.match(staleMessages, /no longer in the available model registry/);
		} finally {
			staleWs.cleanup();
		}
	} finally {
		ws.cleanup();
	}
});

test("revisiting a completed profile preserves completion, and direct startup callers suppress duplicates", async () => {
	const ws = createTempWorkspace();
	try {
		writeJson(path.join(ws.agentDir, "onboarding.json"), pendingState());
		writeJson(path.join(ws.agentDir, "settings.json"), { theme: "dark" });
		const first = setup(ws);
		first.host.selectAnswers.push("Start onboarding");
		first.host.confirmAnswers.push(true);
		first.host.queueKeyDriver([
			key("enter"),
			key("enter"),
			key("down"),
			key("enter"),
			key("enter"),
			key("enter"),
			key("enter"),
		]);
		await first.host.host.fire("session_start", { reason: "startup" });
		const completed = readOnboardingState(ws.agentDir).state!;
		assert.equal(completed.status, "completed");
		const completedAt = completed.completedAt;
		const completionMessage = first.host.host.notifications.filter((item) => /Onboarding changes applied|Onboarding completed/.test(item.message)).at(-1)!;
		assert.match(completionMessage.message, /Validation \(re-read from saved settings/);
		assert.match(completionMessage.message, /Useful commands:/);
		assert.match(completionMessage.message, /Example workflow:/);
		assert.match(completionMessage.message, /\/reload/);
		assert.match(completionMessage.message, /Revisit any section/);

		// Manual revisit then quit must not reset completion.
		const revisit = setup(ws);
		revisit.host.queueKeyDriver(["q"]);
		await revisit.host.host.runCommand("onboarding", "");
		const afterRevisit = readOnboardingState(ws.agentDir).state!;
		assert.equal(afterRevisit.status, "completed");
		assert.equal(afterRevisit.completedAt, completedAt);

		// Direct handleSessionStart callers also suppress concurrent duplicate prompts.
		const dupWs = createTempWorkspace();
		try {
			writeJson(path.join(dupWs.agentDir, "onboarding.json"), pendingState());
			const dup = createOnboardingHost({
				cwd: dupWs.cwd,
				trusted: true,
				modelRegistry: { getAvailable: () => [model("anthropic", "claude-test", "Claude Test")] },
			});
			const dupDeps: OnboardingDeps = {
				agentDir: () => dupWs.agentDir,
				env: {},
				now: () => new Date("2026-01-01T00:00:00.000Z"),
			};
			dup.selectAnswers.push("Remind me later");
			await Promise.all([
				handleSessionStart(dup.host.pi, dup.host.ctx, { reason: "startup" }, dupDeps),
				handleSessionStart(dup.host.pi, dup.host.ctx, { reason: "startup" }, dupDeps),
			]);
			assert.equal(dup.selectCalls.length, 1);
		} finally {
			dupWs.cleanup();
		}
	} finally {
		ws.cleanup();
	}
});

test("dashboard help, narrow header, theme invalidation, skip-preserves-draft, and safe progress explanation", async () => {
	const ws = createTempWorkspace();
	try {
		const themeState = { color: "red" };
		const theme = {
			fg: (color: string, text: string) => `<${themeState.color}:${color}:${text}>`,
			bold: (text: string) => `{b:${text}}`,
		};
		const env = {
			draft: createDefaultDraft(),
			startStep: "welcome" as const,
			lastCompletedStep: null,
			trusted: true,
			agentDir: ws.agentDir,
			projectDir: path.join(ws.cwd, ".pi"),
			modelGroups: [],
			availableTools: [],
			roleBase: {},
			currentDefaults: {},
			integrationResults: {},
			buildPreview: () => ({ ok: true, errors: [], lines: ["No configuration changes."] }),
		};
		let result: any;
		const component = createOnboardingDashboardComponent(
			env,
			{ requestRender: () => undefined },
			theme,
			undefined,
			(value) => {
				result = value;
			},
		);

		const narrow = component.render(32);
		for (const line of narrow) {
			assert.ok(visibleWidth(line) <= 32, `narrow line exceeds width: ${JSON.stringify(line)}`);
		}
		const narrowText = narrow.join("\n");
		assert.match(narrowText, /step 1\/6/);
		assert.match(narrowText, /\[#*-+\]/);
		assert.match(narrowText, /onboarding\.json/);
		assert.match(narrowText, /\? help/);

		// Help view explains controls, saved progress, and skip vs reset; escape returns.
		component.handleInput("?");
		for (const line of component.render(32)) {
			assert.ok(visibleWidth(line) <= 32, `narrow help line exceeds width: ${JSON.stringify(line)}`);
		}
		const helpText = component.render(80).join("\n");
		assert.match(helpText, /Help & saved progress/);
		assert.match(helpText, /Saved on exit/);
		assert.match(helpText, /Skipping a section advances and keeps its current choices/);
		assert.match(helpText, /secrets are never stored/);
		assert.match(helpText, /requires re-confirming/i);
		assert.match(helpText, /onboarding\.json/);
		component.handleInput(key("escape"));
		assert.match(component.render(80).join("\n"), /Welcome to Pi onboarding/);

		// Cache invalidation re-renders with the active theme colors.
		assert.ok(component.render(80).join("\n").includes("<red:accent:"));
		themeState.color = "blue";
		component.invalidate();
		const rerendered = component.render(80).join("\n");
		assert.ok(rerendered.includes("<blue:accent:"));
		assert.equal(rerendered.includes("<red:accent:"), false);

		// Skipping a section preserves existing draft choices instead of resetting them.
		const roleDraft = createDefaultDraft();
		roleDraft.mode = "advanced";
		roleDraft.roles.explore = { model: { kind: "model", provider: "anthropic", model: "claude-test" } };
		const skipComponent = createOnboardingDashboardComponent(
			{ ...env, draft: roleDraft, startStep: "roles" },
			{ requestRender: () => undefined },
			undefined,
			undefined,
			(value) => {
				result = value;
			},
		);
		skipComponent.handleInput("s");
		assert.match(skipComponent.render(80).join("\n"), /Integrations/);
		skipComponent.handleInput("q");
		assert.equal(result.type, "cancel");
		assert.equal(result.step, "integrations");
		assert.deepEqual(result.draft.roles.explore.model, {
			kind: "model",
			provider: "anthropic",
			model: "claude-test",
		});
	} finally {
		ws.cleanup();
	}
});
