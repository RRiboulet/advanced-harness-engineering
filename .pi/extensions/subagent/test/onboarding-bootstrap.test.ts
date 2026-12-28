// `scripts/bootstrap.sh` is an assisted, read-only-by-default onboarding
// bootstrap. These tests run the real script from a throwaway checkout against
// throwaway HOME/agent directories and fake commands only: no network, no real
// package installs, and no privileged commands are ever executed.
//
// The properties that matter are filesystem effects and command arguments:
// markers are created exclusively with mode 0600 only after a verified fresh
// local-path harness install, existing installations are never prompted or
// backfilled, and conflicts/worktrees/devcontainers never get package installs.

import assert from "node:assert/strict";
import { copyFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";

import { readOnboardingState, shouldPromptOnStartup } from "../../onboarding/state.ts";

const REPO_ROOT = path.resolve(new URL("../../../..", import.meta.url).pathname);
const SOURCE_SCRIPT = path.join(REPO_ROOT, "scripts/bootstrap.sh");

const sandboxRoots: string[] = [];
after(() => {
	for (const root of sandboxRoots) rmSync(root, { recursive: true, force: true });
});

function systemCommand(cmd: string): string | null {
	const result = spawnSync("bash", ["-c", `command -v ${cmd}`], { encoding: "utf8", env: process.env });
	return result.status === 0 ? result.stdout.trim() : null;
}

const SYSTEM_COMMANDS: Record<string, string | null> = {};
for (const cmd of [
	"bash",
	"sh",
	"env",
	"dirname",
	"basename",
	"pwd",
	"cat",
	"sed",
	"grep",
	"tr",
	"cut",
	"head",
	"tail",
	"wc",
	"stat",
	"chmod",
	"mkdir",
	"mv",
	"rm",
	"cp",
	"ln",
	"date",
	"readlink",
	"jq",
	"python3",
	"git",
	"id",
]) {
	SYSTEM_COMMANDS[cmd] = systemCommand(cmd);
}
const REAL_NODE = process.execPath;
const REAL_GIT = SYSTEM_COMMANDS.git ?? "";
const REAL_ID = SYSTEM_COMMANDS.id ?? "";

function shq(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function executable(file: string, body: string): void {
	writeFileSync(file, body);
	chmodSync(file, 0o755);
}

function snapshotTree(root: string): string {
	const entries: string[] = [];
	const walk = (dir: string, prefix: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			const file = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				entries.push(`d ${rel}`);
				walk(file, rel);
			} else if (entry.isSymbolicLink()) {
				entries.push(`l ${rel}`);
			} else {
				const stat = statSync(file);
				entries.push(`f ${rel} ${stat.mode & 0o777} ${readFileSync(file, "utf8")}`);
			}
		}
	};
	walk(root, "");
	return entries.join("\n");
}

function makePiScript(logVar = "FAKE_LOG"): string {
	return `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then
	printf '%s\\n' "\${FAKE_PI_VERSION:-pi 1.2.3}"
	exit 0
fi
if [ "$1" = "install" ]; then
	if [ -n "\${${logVar}:-}" ]; then
		printf 'pi install\\t%s\\n' "\${2:-}" >> "$${logVar}"
	fi
	if [ "\${FAKE_PI_PROGRESS:-0}" = "1" ]; then
		printf 'Installing %s...\\nInstalled %s\\n' "\${2:-}" "\${2:-}"
	fi
	if [ "\${FAKE_PI_FAIL:-0}" = "1" ]; then exit 1; fi
	if [ "\${FAKE_PI_NO_WRITE:-0}" = "1" ]; then exit 0; fi
	mkdir -p "\${PI_CODING_AGENT_DIR:?}"
	if [ "\${FAKE_PI_CONFLICT:-0}" = "1" ]; then
		printf '{"packages":["%s","git:github.com/example/advanced-harness-engineering"]}\\n' "\${2:-}" > "$PI_CODING_AGENT_DIR/settings.json"
	else
		printf '{"packages":["%s"]}\\n' "\${2:-}" > "$PI_CODING_AGENT_DIR/settings.json"
	fi
	if [ "\${FAKE_PI_WRITE_THEN_FAIL:-0}" = "1" ]; then exit 1; fi
	exit 0
fi
exit 0
`;
}

interface Sandbox {
	root: string;
	home: string;
	agentDir: string;
	checkout: string;
	script: string;
	fakeBin: string;
	baseBin: string;
	log: string;
	piTemplate: string;
	env: NodeJS.ProcessEnv;
}

function installFake(box: Sandbox, name: string, body: string): void {
	executable(path.join(box.fakeBin, name), body);
}

function removeFake(box: Sandbox, name: string): void {
	rmSync(path.join(box.fakeBin, name), { force: true });
}

function makeSandbox(options: Partial<{ pi: boolean; git: boolean; node: boolean; npm: boolean; optional: boolean; curl: boolean; brew: boolean }> = {}): Sandbox {
	const root = realpathSync(mkdtempSync(path.join(tmpdir(), "onboarding-bootstrap-")));
	sandboxRoots.push(root);
	const home = path.join(root, "home");
	const checkout = path.join(root, "checkout");
	const fakeBin = path.join(root, "fake-bin");
	const baseBin = path.join(root, "base-bin");
	const tmp = path.join(root, "tmp");
	const log = path.join(root, "calls.log");
	const npmPrefix = path.join(root, "npm-prefix");
	const piTemplate = path.join(root, "pi-template.sh");

	for (const dir of [home, path.join(checkout, "scripts"), path.join(checkout, ".pi", "extensions"), fakeBin, baseBin, tmp, npmPrefix]) {
		mkdirSync(dir, { recursive: true });
	}

	copyFileSync(SOURCE_SCRIPT, path.join(checkout, "scripts/bootstrap.sh"));
	chmodSync(path.join(checkout, "scripts/bootstrap.sh"), 0o755);
	writeFileSync(
		path.join(checkout, "package.json"),
		`${JSON.stringify({ name: "advanced-harness-engineering", version: "5.0.0", private: true, type: "module" })}\n`,
	);
	writeFileSync(path.join(checkout, ".pi", "settings.json"), `${JSON.stringify({ defaultTools: ["+codemode"] })}\n`);
	writeFileSync(log, "");

	for (const [name, target] of Object.entries(SYSTEM_COMMANDS)) {
		if (!target) continue;
		// git, node and npm are supplied as fakes so missing-tool scenarios are real.
		if (name === "git" || name === "node" || name === "npm" || name === "id") continue;
		symlinkSync(target, path.join(baseBin, name));
	}

	const box: Sandbox = {
		root,
		home,
		agentDir: path.join(home, ".pi", "agent"),
		checkout,
		script: path.join(checkout, "scripts/bootstrap.sh"),
		fakeBin,
		baseBin,
		log,
		piTemplate,
		env: {
			PATH: `${fakeBin}:${baseBin}`,
			HOME: home,
			SHELL: "/bin/bash",
			LC_ALL: "C",
			TZ: "UTC",
			TMPDIR: tmp,
			FAKE_LOG: log,
			FAKE_PI_TEMPLATE: piTemplate,
			FAKE_PI_INSTALL_TO: path.join(fakeBin, "pi"),
			FAKE_NPM_PREFIX: npmPrefix,
			FAKE_NPM_VERSION: "11.0.0",
			FAKE_NODE_VERSION: "v22.19.0",
			FAKE_GIT_VERSION: "git version 2.43.0",
			FAKE_PI_VERSION: "pi 1.2.3",
			FAKE_UNAME_S: "Linux",
			FAKE_UNAME_M: "x86_64",
			FAKE_UNAME_R: "6.8.0-generic",
			FAKE_UID: "1000",
			FAKE_BREW_BIN: fakeBin,
			REAL_NODE,
			REAL_GIT,
			REAL_ID,
		},
	};

	writeFileSync(piTemplate, makePiScript());
	chmodSync(piTemplate, 0o755);

	installFake(
		box,
		"uname",
		`#!/usr/bin/env bash
case "\${1:-}" in
	-s) printf '%s\\n' "\${FAKE_UNAME_S:-Linux}" ;;
	-m) printf '%s\\n' "\${FAKE_UNAME_M:-x86_64}" ;;
	-r) printf '%s\\n' "\${FAKE_UNAME_R:-6.8.0-generic}" ;;
	*) printf '%s\\n' "\${FAKE_UNAME_S:-Linux}" ;;
esac
`,
	);
	installFake(
		box,
		"sudo",
		`#!/usr/bin/env bash
printf 'sudo %s\\n' "$*" >> "\${FAKE_LOG:?}"
exit 99
`,
	);
	installFake(
		box,
		"apt-get",
		`#!/usr/bin/env bash
exit 0
`,
	);
	installFake(
		box,
		"node",
		`#!/usr/bin/env bash
if [ "$1" = "--version" ]; then
	printf '%s\\n' "\${FAKE_NODE_VERSION:-v22.19.0}"
	exit 0
fi
exec ${shq(REAL_NODE)} "$@"
`,
	);

	if (options.git !== false) {
		installFake(
			box,
			"git",
			`#!/usr/bin/env bash
if [ "$1" = "--version" ]; then
	printf '%s\\n' "\${FAKE_GIT_VERSION:-git version 2.43.0}"
	exit 0
fi
if [ -n "\${REAL_GIT:-}" ]; then exec "$REAL_GIT" "$@"; fi
exit 1
`,
		);
	} else {
		removeFake(box, "git");
	}

	if (options.node === false) removeFake(box, "node");

	if (options.npm !== false) {
		installFake(
			box,
			"npm",
			`#!/usr/bin/env bash
if [ "$1" = "--version" ]; then
	printf '%s\\n' "\${FAKE_NPM_VERSION:-11.0.0}"
	exit 0
fi
if [ "$1" = "prefix" ] && [ "$2" = "-g" ]; then
	printf '%s\\n' "\${FAKE_NPM_PREFIX:-$HOME/.npm-global}"
	exit 0
fi
if [ "$1" = "install" ]; then
	printf 'npm %s\\n' "$*" >> "\${FAKE_LOG:?}"
	if [ "\${FAKE_NPM_FAIL:-0}" = "1" ]; then exit 1; fi
	if [ -n "\${FAKE_PI_INSTALL_TO:-}" ] && [ -n "\${FAKE_PI_TEMPLATE:-}" ]; then
		cp "$FAKE_PI_TEMPLATE" "$FAKE_PI_INSTALL_TO"
		chmod +x "$FAKE_PI_INSTALL_TO"
	fi
	exit 0
fi
exit 1
`,
		);
	} else {
		removeFake(box, "npm");
	}

	if (options.pi !== false) {
		installFake(box, "pi", makePiScript());
	}

	if (options.optional) {
		installFake(
			box,
			"gh",
			`#!/usr/bin/env bash
if [ "$1" = "--version" ]; then printf '%s\\n' "\${FAKE_GH_VERSION:-gh version 2.45.0}"; exit 0; fi
if [ "$1" = "auth" ]; then printf 'gh auth\\t%s\\n' "$*" >> "\${FAKE_LOG:?}"; exit "\${FAKE_GH_AUTH:-0}"; fi
exit 0
`,
		);
		installFake(
			box,
			"docker",
			`#!/usr/bin/env bash
printf '%s\\n' "\${FAKE_DOCKER_VERSION:-Docker version 27.0.0, build fake}"
`,
		);
		installFake(
			box,
			"tmux",
			`#!/usr/bin/env bash
printf '%s\\n' "\${FAKE_TMUX_VERSION:-tmux 3.4}"
`,
		);
	}

	if (options.curl) {
		installFake(
			box,
			"curl",
			`#!/usr/bin/env bash
printf 'curl %s\\n' "$*" >> "\${FAKE_LOG:?}"
if [ "\${FAKE_CURL_FAIL:-0}" = "1" ]; then exit 1; fi
if [ -n "\${FAKE_PI_INSTALL_TO:-}" ] && [ -n "\${FAKE_PI_TEMPLATE:-}" ]; then
	printf '#!/bin/sh\\ncp %s %s\\nchmod +x %s\\n' "$FAKE_PI_TEMPLATE" "$FAKE_PI_INSTALL_TO" "$FAKE_PI_INSTALL_TO"
fi
`,
		);
	}

	if (options.brew) {
		installFake(
			box,
			"brew",
			`#!/usr/bin/env bash
if [ "$1" = "install" ]; then
	printf 'brew install\\t%s\\n' "\${2:-}" >> "\${FAKE_LOG:?}"
	if [ "\${FAKE_BREW_FAIL:-0}" = "1" ]; then exit 1; fi
	if [ -n "\${FAKE_BREW_BIN:-}" ] && [ -n "\${2:-}" ]; then
		case "$2" in
		git) body='if [ "$1" = "--version" ]; then echo "git version 2.43.0"; exit 0; fi; exit 0' ;;
		node) body='if [ "$1" = "--version" ]; then echo "v22.19.0"; exit 0; fi; exit 0' ;;
		gh) body='if [ "$1" = "--version" ]; then echo "gh version 2.45.0"; exit 0; fi; exit 0' ;;
		tmux) body='if [ "$1" = "--version" ]; then echo "tmux 3.4"; exit 0; fi; if [ "$1" = "-V" ]; then echo "tmux 3.4"; exit 0; fi; exit 0' ;;
		*) body='exit 0' ;;
		esac
		printf '#!/usr/bin/env bash\\n%s\\n' "$body" > "\${FAKE_BREW_BIN}/$2"
		chmod +x "\${FAKE_BREW_BIN}/$2"
	fi
	exit 0
fi
exit 1
`,
		);
	}

	// Fake id so brew eligibility is deterministic even under a root test runner.
	installFake(
		box,
		"id",
		`#!/usr/bin/env bash
if [ "$1" = "-u" ]; then printf '%s\\n' "\${FAKE_UID:-1000}"; exit 0; fi
exec ${shq(REAL_ID || "/usr/bin/id")} "$@"
`,
	);

	return box;
}

function run(box: Sandbox, args: string[] = [], input = "", envOverrides: NodeJS.ProcessEnv = {}) {
	return spawnSync("bash", [box.script, ...args], {
		encoding: "utf8",
		env: { ...box.env, ...envOverrides },
		input,
	});
}

function readLog(box: Sandbox): string {
	return readFileSync(box.log, "utf8");
}

function writeAgentSettings(box: Sandbox, settings: unknown): void {
	mkdirSync(box.agentDir, { recursive: true });
	writeFileSync(path.join(box.agentDir, "settings.json"), `${JSON.stringify(settings)}\n`);
}

function markerPath(box: Sandbox): string {
	return path.join(box.agentDir, "onboarding.json");
}

test("--help is read-only and documents usage, check mode, and the onboarding marker", () => {
	const box = makeSandbox();
	const result = run(box, ["--help"]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /--check/u);
	assert.match(result.stdout, /--install/u);
	assert.match(result.stdout, /onboarding\.json/u);
	assert.match(result.stdout, /pi install/u);
	assert.equal(existsSync(box.agentDir), false, "help must not create the agent dir");
	assert.equal(readLog(box), "");
});

test("--check reports environment and never writes, installs, or creates a marker", () => {
	const box = makeSandbox({ optional: true });
	const result = run(box, ["--check"]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /Platform: linux \(Linux, x86_64/u);
	assert.match(result.stdout, /Package manager: apt-get/u);
	assert.match(result.stdout, /git\s+git version 2\.43\.0/u);
	assert.match(result.stdout, /node\s+v22\.19\.0/u);
	assert.match(result.stdout, /npm\s+11\.0\.0/u);
	assert.match(result.stdout, /pi\s+1\.2\.3/u);
	assert.match(result.stdout, /gh\s+gh version 2\.45\.0/u);
	assert.match(result.stdout, /docker Docker version 27\.0\.0/u);
	assert.match(result.stdout, /tmux\s+tmux 3\.4/u);
	assert.match(result.stdout, /Harness installation: not-installed/u);
	assert.match(result.stdout, /Onboarding marker: .*onboarding\.json/u);
	assert.match(result.stdout, /absent/u);
	assert.match(result.stdout, /Supported safe installs/u);
	assert.equal(existsSync(box.agentDir), false, "check must not create the active agent dir");
	assert.equal(existsSync(markerPath(box)), false);
	assert.equal(readLog(box), "", "check must not invoke install commands");
});

test("--install harness --json emits only valid JSON when pi prints install progress", () => {
	const box = makeSandbox();
	const result = run(box, ["--install", "harness", "--json"], "", { FAKE_PI_PROGRESS: "1" });
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stderr, /Installing .*\.\.\.\nInstalled /u, "install progress belongs on stderr in JSON mode");
	const report = JSON.parse(result.stdout) as Record<string, any>;
	assert.equal(report.schemaVersion, 1);
	assert.equal(report.harness.state, "installed");
	assert.equal(report.onboarding.createdThisRun, true);
	assert.deepEqual(
		report.actionResults.map((item: any) => [item.id, item.status]),
		[["harness", "installed"]],
	);
	assert.equal(readLog(box).trim(), `pi install\t${box.checkout}`);
	assert.equal(existsSync(markerPath(box)), true);
	assert.equal(statSync(markerPath(box)).mode & 0o777, 0o600);
});

test("--install harness --json reports conflicts as valid JSON with a nonzero exit and no writes", () => {
	const box = makeSandbox();
	writeAgentSettings(box, { packages: ["git:github.com/RRiborlet/advanced-harness-engineering"] });
	const result = run(box, ["--install", "harness", "--json"]);
	assert.notEqual(result.status, 0);
	const report = JSON.parse(result.stdout) as Record<string, any>;
	assert.equal(report.schemaVersion, 1);
	assert.equal(report.harness.state, "conflict");
	assert.ok(report.harness.conflicts.length > 0);
	assert.deepEqual(
		report.actionResults.map((item: any) => [item.id, item.status]),
		[["harness", "failed"]],
	);
	assert.match(result.stderr, /Harness: not installed because conflicts were detected/u);
	assert.equal(readLog(box), "");
	assert.equal(existsSync(markerPath(box)), false);
});

test("--install harness --json reports install failure as valid JSON with a nonzero exit and no marker", () => {
	const box = makeSandbox();
	const result = run(box, ["--install", "harness", "--json"], "", { FAKE_PI_FAIL: "1" });
	assert.notEqual(result.status, 0);
	const report = JSON.parse(result.stdout) as Record<string, any>;
	assert.equal(report.schemaVersion, 1);
	assert.equal(report.onboarding.createdThisRun, false);
	assert.deepEqual(
		report.actionResults.map((item: any) => [item.id, item.status]),
		[["harness", "failed"]],
	);
	assert.match(result.stderr, /Harness: pi install failed; nothing was marked fresh/u);
	assert.equal(readLog(box).trim(), `pi install\t${box.checkout}`);
	assert.equal(existsSync(markerPath(box)), false);
});

test("--check --json emits valid machine-readable state without leaking secrets", () => {
	const box = makeSandbox({ optional: true });
	mkdirSync(box.agentDir, { recursive: true });
	writeFileSync(
		path.join(box.agentDir, "settings.json"),
		`${JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-example", packages: [] })}\n`,
	);
	writeFileSync(path.join(box.agentDir, "auth.json"), `${JSON.stringify({ anthropic: { key: "super-secret-token" } })}\n`);
	chmodSync(path.join(box.agentDir, "auth.json"), 0o600);
	writeFileSync(path.join(box.agentDir, "trust.json"), `${JSON.stringify({ [box.checkout]: true })}\n`);

	const result = run(box, ["--check", "--json"], "", { ANTHROPIC_API_KEY: "env-secret-value" });
	assert.equal(result.status, 0, result.stderr);
	assert.doesNotMatch(result.stdout, /super-secret-token|env-secret-value/u, "JSON report must not include secret values");
	const report = JSON.parse(result.stdout) as Record<string, any>;
	assert.equal(report.schemaVersion, 1);
	assert.equal(report.environment.platform, "linux");
	assert.equal(report.environment.os, "Linux");
	assert.equal(report.environment.arch, "x86_64");
	assert.equal(report.tools.pi.version, "pi 1.2.3");
	assert.equal(report.optional.gh.present, true);
	assert.equal(report.agentDir.path, box.agentDir);
	assert.equal(report.harness.state, "not-installed");
	assert.equal(report.onboarding.exists, false);
	assert.equal(report.onboarding.markerPath, markerPath(box));
	assert.equal(report.config.authPresent, true);
	assert.equal(report.config.authMode, "600");
	assert.equal(report.config.authReady, true);
	assert.match(report.config.providerEnvSet, /ANTHROPIC_API_KEY/u);
	assert.equal(report.config.repoTrusted, true);
	assert.equal(report.actions.harness.status, "supported");
	assert.equal(report.readiness.ready, false);
	assert.equal(readLog(box), "");
});

test("fresh interactive harness install verifies local path and creates the pending marker exclusively with mode 600", () => {
	const box = makeSandbox({ optional: true });
	const result = run(box, [], "y\n");
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
	assert.match(result.stdout, /Install the harness from this local checkout\?/u);
	assert.match(result.stdout, /Harness: installed and verified/u);
	assert.match(result.stdout, /Next: start Pi from/u);
	assert.match(result.stdout, /authenticate in Pi with \/login/u);
	assert.match(result.stdout, /Onboarding marker: created/u);

	const log = readLog(box);
	assert.equal(
		log.trim(),
		`pi install\t${box.checkout}`,
		"exact local checkout path must be passed to pi install; never git:, and no duplicate calls",
	);
	assert.doesNotMatch(log, /npm install|sudo|curl/u, "no privileged or unnecessary installs");

	const settings = JSON.parse(readFileSync(path.join(box.agentDir, "settings.json"), "utf8")) as { packages: string[] };
	assert.deepEqual(settings.packages, [box.checkout]);

	const marker = markerPath(box);
	const stat = statSync(marker);
	assert.equal(stat.mode & 0o777, 0o600, "onboarding marker must be reader/writer only");
	const body = JSON.parse(readFileSync(marker, "utf8")) as Record<string, unknown>;
	assert.deepEqual(Object.keys(body), ["schemaVersion", "installedAt", "status", "lastCompletedStep"]);
	assert.equal(body.schemaVersion, 1);
	assert.equal(body.status, "pending");
	assert.equal(body.lastCompletedStep, null);
	assert.match(body.installedAt as string, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u);
	assert.ok(!Number.isNaN(Date.parse(body.installedAt as string)));
	assert.deepEqual(readdirSync(box.agentDir).sort(), ["onboarding.json", "settings.json"]);

	const stateRead = readOnboardingState(box.agentDir);
	assert.equal(stateRead.exists, true);
	assert.equal(stateRead.error, undefined, "the real onboarding state reader must accept the generated marker");
	assert.equal(stateRead.state?.status, "pending");
	assert.equal(
		shouldPromptOnStartup({ stateRead, mode: "tui", env: {}, now: new Date() }).reason,
		"fresh-install",
	);
});

test("declining the harness install writes nothing and creates no marker", () => {
	const box = makeSandbox();
	const result = run(box, [], "n\n");
	assert.equal(result.status, 0, result.stderr);
	assert.equal(readLog(box), "");
	assert.equal(existsSync(path.join(box.agentDir, "settings.json")), false);
	assert.equal(existsSync(markerPath(box)), false);
	assert.match(result.stdout, /Onboarding marker: absent/u);
});

test("existing harness user with no marker is not prompted and gets no synthetic marker", () => {
	const box = makeSandbox();
	writeAgentSettings(box, { packages: [{ source: box.checkout }], theme: "dark" });
	const result = run(box, [], "y\ny\n");
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /Harness installation: installed/u);
	assert.doesNotMatch(result.stdout, /Install the harness from this local checkout\?/u, "existing users must not be prompted as fresh");
	assert.doesNotMatch(result.stdout, /Install .+\?/u, "existing harness users are not prompted for onboarding actions");
	assert.equal(readLog(box), "");
	assert.equal(existsSync(markerPath(box)), false, "missing marker alone must never be treated as freshness");
	const settings = JSON.parse(readFileSync(path.join(box.agentDir, "settings.json"), "utf8")) as { packages: unknown[] };
	assert.equal(settings.packages.length, 1);
});

test("existing project-local harness is recognized and not duplicated", () => {
	const box = makeSandbox();
	mkdirSync(path.join(box.checkout, ".pi"), { recursive: true });
	writeFileSync(
		path.join(box.checkout, ".pi", "settings.json"),
		`${JSON.stringify({ packages: [box.checkout] })}\n`,
	);
	const result = run(box, ["--install", "harness"]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /Harness installation: installed-project/u);
	assert.equal(readLog(box), "", "must not add a duplicate user-level install");
	assert.equal(existsSync(markerPath(box)), false);
});

test("re-running after fresh install preserves marker state and avoids duplicate installs", () => {
	const box = makeSandbox();
	assert.equal(run(box, [], "y\n").status, 0);
	const marker = markerPath(box);
	const edited = `${JSON.stringify({
		schemaVersion: 1,
		installedAt: "2025-01-02T03:04:05Z",
		status: "in-progress",
		lastCompletedStep: "verify-auth",
	})}\n`;
	writeFileSync(marker, edited);
	chmodSync(marker, 0o600);

	const second = run(box, [], "y\n");
	assert.equal(second.status, 0, second.stderr);
	assert.equal(readFileSync(marker, "utf8"), edited, "marker state must be preserved byte-for-byte");
	assert.equal(readLog(box).trim(), `pi install\t${box.checkout}`, "no duplicate install on rerun");
	assert.equal(statSync(marker).mode & 0o777, 0o600);
});

test("a pre-existing marker is preserved exclusively even if an install is explicitly approved", () => {
	const box = makeSandbox();
	mkdirSync(box.agentDir, { recursive: true });
	const marker = markerPath(box);
	const original = `${JSON.stringify({ schemaVersion: 1, installedAt: "2024-01-01T00:00:00Z", status: "paused", lastCompletedStep: "setup" })}\n`;
	writeFileSync(marker, original);
	chmodSync(marker, 0o600);

	const result = run(box, ["--install", "harness"]);
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
	assert.equal(readFileSync(marker, "utf8"), original, "existing marker must never be overwritten");
	assert.equal(readLog(box).trim(), `pi install\t${box.checkout}`);
	assert.match(result.stdout, /existing .*onboarding\.json preserved/u);
});

test("failed or unverified pi install never creates an onboarding marker", () => {
	const failed = makeSandbox();
	const failedResult = run(failed, ["--install", "harness"], "", { FAKE_PI_FAIL: "1" });
	assert.notEqual(failedResult.status, 0);
	assert.match(failedResult.stdout, /pi install failed/u);
	assert.equal(existsSync(markerPath(failed)), false);
	const failedRetry = run(failed, ["--install", "harness"]);
	assert.equal(failedRetry.status, 0, failedRetry.stderr);
	assert.equal(existsSync(markerPath(failed)), true, "a safe retry after failure installs once and marks the fresh install");
	assert.equal(readLog(failed).trim().split("\n").length, 2);

	const unverified = makeSandbox();
	const unverifiedResult = run(unverified, ["--install", "harness"], "", { FAKE_PI_NO_WRITE: "1" });
	assert.notEqual(unverifiedResult.status, 0);
	assert.match(unverifiedResult.stdout, /could not be verified/u);
	assert.equal(existsSync(markerPath(unverified)), false, "exit 0 without verified declaration must not create marker");
	const unverifiedRetry = run(unverified, ["--install", "harness"]);
	assert.equal(unverifiedRetry.status, 0, unverifiedRetry.stderr);
	assert.equal(existsSync(markerPath(unverified)), true);
	assert.equal(readLog(unverified).trim().split("\n").length, 2);
});

test("post-install conflicts prevent verification and marker creation", () => {
	const box = makeSandbox();
	const result = run(box, ["--install", "harness"], "", { FAKE_PI_CONFLICT: "1" });
	assert.notEqual(result.status, 0);
	assert.match(result.stdout, /installation left conflicts/u);
	assert.match(result.stdout, /remote copy/u);
	assert.equal(existsSync(markerPath(box)), false, "a conflicted installation must not issue an onboarding marker");
	const settings = JSON.parse(readFileSync(path.join(box.agentDir, "settings.json"), "utf8")) as { packages: string[] };
	assert.equal(settings.packages[0], box.checkout);
});

test("conflicting remote/other-checkout or duplicate user+project installs block install and marker creation", () => {
	const remote = makeSandbox();
	writeAgentSettings(remote, { packages: ["git:github.com/RRiborlet/advanced-harness-engineering"] });
	const remoteResult = run(remote, ["--install", "harness"]);
	assert.notEqual(remoteResult.status, 0);
	assert.match(remoteResult.stdout, /conflict/u);
	assert.match(remoteResult.stdout, /remote copy/u);
	assert.equal(readLog(remote), "");
	assert.equal(existsSync(markerPath(remote)), false);

	const other = makeSandbox();
	const otherCheckout = path.join(other.root, "other-checkout");
	mkdirSync(otherCheckout, { recursive: true });
	writeFileSync(path.join(otherCheckout, "package.json"), `${JSON.stringify({ name: "advanced-harness-engineering" })}\n`);
	writeAgentSettings(other, { packages: [otherCheckout] });
	const otherResult = run(other, ["--install", "harness"]);
	assert.notEqual(otherResult.status, 0);
	assert.match(otherResult.stdout, /another checkout/u);
	assert.equal(readLog(other), "");
	assert.equal(existsSync(markerPath(other)), false);

	const duplicate = makeSandbox();
	writeAgentSettings(duplicate, { packages: [duplicate.checkout] });
	writeFileSync(
		path.join(duplicate.checkout, ".pi", "settings.json"),
		`${JSON.stringify({ packages: [duplicate.checkout] })}\n`,
	);
	const duplicateResult = run(duplicate, ["--check"]);
	assert.equal(duplicateResult.status, 0, duplicateResult.stderr);
	assert.match(duplicateResult.stdout, /both user-level and project-locally/u);
	assert.match(duplicateResult.stdout, /Harness installation: conflict/u);
	assert.equal(existsSync(markerPath(duplicate)), false);
});

test("linked git worktree reports package-free guidance and refuses a package install", () => {
	const box = makeSandbox();
	const worktree = path.join(box.root, "worktree");
	const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
	const git = (args: string[], cwd = box.checkout) => {
		const result = spawnSync(REAL_GIT, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", env: gitEnv });
		assert.equal(result.status, 0, result.stderr);
		return result.stdout.trim();
	};
	git(["init", "-q", "-b", "main"]);
	git(["add", "-A"]);
	git(["commit", "-qm", "init"]);
	git(["worktree", "add", "-q", worktree, "-b", "wt"]);

	const script = path.join(worktree, "scripts/bootstrap.sh");
	const result = spawnSync("bash", [script, "--check"], { encoding: "utf8", env: box.env });
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /Platform: linux/u);
	assert.match(result.stdout, /Worktree: linked worktree/u);
	assert.match(result.stdout, /bin\/pi-agent-dir/u);
	assert.match(result.stdout, /Harness installation: conflict/u);

	const install = spawnSync("bash", [script, "--install", "harness"], { encoding: "utf8", env: box.env });
	assert.notEqual(install.status, 0);
	assert.equal(readLog(box), "", "worktree must never install the package");
	assert.equal(existsSync(markerPath(box)), false);
});

test("devcontainer loads checkout resources without a package install or marker", () => {
	const box = makeSandbox();
	mkdirSync(box.agentDir, { recursive: true });
	writeFileSync(path.join(box.agentDir, "settings.json"), "{}\n");
	const check = run(box, ["--check"], "", { DEVCONTAINER: "1" });
	assert.equal(check.status, 0, check.stderr);
	assert.match(check.stdout, /Platform: devcontainer/u);
	assert.match(check.stdout, /Harness installation: checkout/u);
	assert.equal(readLog(box), "");

	const interactive = run(box, [], "y\ny\n", { DEVCONTAINER: "1" });
	assert.equal(interactive.status, 0, interactive.stderr);
	assert.doesNotMatch(interactive.stdout, /Install .+\?/u);
	assert.equal(readLog(box), "");
	assert.equal(existsSync(markerPath(box)), false);
});

test("missing Pi is installed through the safe npm path without sudo, then harness and marker are installed", () => {
	const box = makeSandbox({ pi: false });
	const result = run(box, [], "y\ny\n");
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
	const log = readLog(box);
	assert.match(log, /npm install -g --ignore-scripts @earendil-works\/pi-coding-agent/u);
	assert.match(log, new RegExp(`pi install\\t${box.checkout.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "u"));
	assert.doesNotMatch(log, /^sudo /mu, "no privileged command may ever run");
	assert.equal(existsSync(path.join(box.fakeBin, "pi")), true);
	assert.equal(existsSync(markerPath(box)), true);
	const marker = JSON.parse(readFileSync(markerPath(box), "utf8")) as { status: string };
	assert.equal(marker.status, "pending");
});

test("missing Pi never downloads or executes a remote shell installer", () => {
	const box = makeSandbox({ pi: false, npm: false, curl: true });
	const result = run(box, ["--install", "pi"]);
	assert.notEqual(result.status, 0);
	assert.equal(readLog(box), "", "curl and other remote downloaders must never run");
	assert.doesNotMatch(result.stdout, /install\.sh/u);
	assert.match(result.stdout, /cannot install automatically/u);
	assert.match(result.stdout, /manual:/u);
	assert.equal(existsSync(path.join(box.fakeBin, "pi")), false);
	assert.equal(existsSync(markerPath(box)), false);

	const check = run(box, ["--check"]);
	assert.equal(check.status, 0, check.stderr);
	assert.doesNotMatch(check.stdout, /curl -fsSL|install\.sh/u);
	assert.match(check.stdout, /pi\s+missing/u);
	assert.match(check.stdout, /https:\/\/pi\.dev/u);
});

test("macOS and WSL2 are detected and supported install methods are reported", () => {
	const mac = makeSandbox({ pi: false, npm: false, git: false, node: false, brew: true, curl: true });
	const macResult = run(mac, ["--check"], "", { FAKE_UNAME_S: "Darwin", FAKE_UNAME_M: "arm64", FAKE_UNAME_R: "23.0.0" });
	assert.equal(macResult.status, 0, macResult.stderr);
	assert.match(macResult.stdout, /Platform: macos \(macOS, arm64/u);
	assert.match(macResult.stdout, /Package manager: brew/u);
	assert.match(macResult.stdout, /Platform support: supported/u);
	assert.match(macResult.stdout, /git: brew install git/u);
	assert.match(macResult.stdout, /node: brew install node/u);
	assert.match(macResult.stdout, /manual: Install the Pi coding agent from https:\/\/pi\.dev/u);
	assert.doesNotMatch(macResult.stdout, /install\.sh/u);
	assert.equal(readLog(mac), "");

	const wsl = makeSandbox();
	const wslResult = run(wsl, ["--check"], "", {
		FAKE_UNAME_R: "5.15.153.1-microsoft-standard-WSL2",
		WSL_DISTRO_NAME: "Ubuntu-24.04",
	});
	assert.equal(wslResult.status, 0, wslResult.stderr);
	assert.match(wslResult.stdout, /Platform: wsl2 \(Linux, x86_64/u);
	assert.match(wslResult.stdout, /Platform support: supported/u);
	assert.match(wslResult.stdout, /Package manager: apt-get/u);
});

test("auth/config readiness detects providers without printing secrets and warns on insecure auth mode", () => {
	const box = makeSandbox();
	mkdirSync(box.agentDir, { recursive: true });
	writeFileSync(
		path.join(box.agentDir, "settings.json"),
		`${JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-example" })}\n`,
	);
	writeFileSync(path.join(box.agentDir, "auth.json"), `${JSON.stringify({ openai: { key: "do-not-print-this" } })}\n`);
	chmodSync(path.join(box.agentDir, "auth.json"), 0o644);

	const result = run(box, ["--check"], "", { OPENAI_API_KEY: "another-secret" });
	assert.equal(result.status, 0, result.stderr);
	assert.doesNotMatch(result.stdout, /do-not-print-this|another-secret/u);
	assert.match(result.stdout, /settings\.json: present=1 valid=valid/u);
	assert.match(result.stdout, /auth\.json: present=1 valid=valid mode=644 ready=1/u);
	assert.match(result.stdout, /provider env vars set: OPENAI_API_KEY/u);
	assert.match(result.stdout, /default model: provider=openai, model=gpt-example/u);
	assert.match(result.stdout, /auth\.json permissions are 644; restrict to 600/u);
	assert.match(result.stdout, /no secret values read or printed/u);
});

test("active agent dir follows --agent-dir and PI_CODING_AGENT_DIR, and marker state is valid JSON", () => {
	const box = makeSandbox();
	const custom = path.join(box.root, "custom-agent");

	const envCheck = run(box, ["--check", "--json"], "", { PI_CODING_AGENT_DIR: custom });
	assert.equal(envCheck.status, 0, envCheck.stderr);
	const envReport = JSON.parse(envCheck.stdout) as Record<string, any>;
	assert.equal(envReport.agentDir.path, custom);
	assert.equal(envReport.agentDir.source, "PI_CODING_AGENT_DIR");
	assert.equal(envReport.onboarding.markerPath, path.join(custom, "onboarding.json"));
	assert.equal(existsSync(custom), false, "check must not create the custom agent dir");

	const install = run(box, ["--agent-dir", custom, "--install", "harness"]);
	assert.equal(install.status, 0, `${install.stdout}\n${install.stderr}`);
	assert.equal(existsSync(path.join(custom, "onboarding.json")), true);
	assert.equal(existsSync(box.agentDir), false, "default agent dir must not be touched when --agent-dir is given");

	const after = run(box, ["--agent-dir", custom, "--check", "--json"]);
	assert.equal(after.status, 0, after.stderr);
	const report = JSON.parse(after.stdout) as Record<string, any>;
	assert.equal(report.agentDir.path, custom);
	assert.equal(report.agentDir.source, "--agent-dir");
	assert.equal(report.harness.state, "installed");
	assert.equal(report.onboarding.exists, true);
	assert.equal(report.onboarding.valid, "valid");
	assert.equal(report.onboarding.schemaVersion, 1);
	assert.equal(report.onboarding.status, "pending");
	assert.equal(report.onboarding.lastCompletedStep, null);
});

test("a Pi binary present off PATH is reported instead of reinstalled", () => {
	const box = makeSandbox({ pi: false });
	const localBin = path.join(box.home, ".local", "bin");
	mkdirSync(localBin, { recursive: true });
	executable(path.join(localBin, "pi"), makePiScript());

	const check = run(box, ["--check", "--json"]);
	assert.equal(check.status, 0, check.stderr);
	const report = JSON.parse(check.stdout) as Record<string, any>;
	assert.equal(report.tools.pi.present, false);
	assert.equal(report.actions.pi.status, "unsupported");
	assert.match(report.readiness.warnings.join("\n"), /not on PATH/u);

	const interactive = run(box, [], "y\ny\n");
	assert.equal(interactive.status, 0, interactive.stderr);
	assert.equal(readLog(box), "", "off-PATH Pi must not trigger a network reinstall");
	assert.equal(existsSync(markerPath(box)), false);
});

test("invalid settings JSON is reported as a blocking conflict and is never overwritten", () => {
	const box = makeSandbox();
	mkdirSync(box.agentDir, { recursive: true });
	const broken = '{"packages": [not-json\n';
	writeFileSync(path.join(box.agentDir, "settings.json"), broken);

	const check = run(box, ["--check"]);
	assert.equal(check.status, 0, check.stderr);
	assert.match(check.stdout, /settings\.json: present=1 valid=invalid/u);
	assert.match(check.stdout, /Harness installation: conflict/u);
	assert.match(check.stdout, /not valid JSON/u);

	const install = run(box, ["--install", "harness"]);
	assert.notEqual(install.status, 0);
	assert.equal(readFileSync(path.join(box.agentDir, "settings.json"), "utf8"), broken);
	assert.equal(readLog(box), "");
	assert.equal(existsSync(markerPath(box)), false);
});

test("--check on a sparse host reports missing tools and guidance without writes, prompts, or installs", () => {
	const box = makeSandbox({ pi: false, npm: false, node: false, git: false });
	const before = snapshotTree(box.root);
	const result = run(box, ["--check"], "y\ny\n");
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /Platform: linux \(Linux, x86_64/u);
	assert.match(result.stdout, /git\s+missing/u);
	assert.match(result.stdout, /node\s+missing/u);
	assert.match(result.stdout, /npm\s+missing/u);
	assert.match(result.stdout, /pi\s+missing/u);
	assert.match(result.stdout, /Optional prerequisites:/u);
	assert.match(result.stdout, /Readiness: not ready/u);
	assert.match(result.stdout, /Supported safe installs/u);
	assert.match(result.stdout, /none available right now/u);
	assert.doesNotMatch(result.stdout, /Proceed\?/u, "--check must never prompt");
	assert.equal(readLog(box), "");
	assert.equal(snapshotTree(box.root), before, "--check must not write anywhere in the isolated home or checkout");
	assert.equal(existsSync(box.agentDir), false);
});

test("unsupported hosts get guidance and blocked actions instead of a guessed install", () => {
	const box = makeSandbox({ pi: false, npm: false, node: false, git: false });
	const result = run(box, ["--check", "--json"], "", { FAKE_UNAME_S: "MINGW64_NT-10.0", FAKE_UNAME_M: "x86_64", FAKE_UNAME_R: "10.0" });
	assert.equal(result.status, 0, result.stderr);
	const report = JSON.parse(result.stdout) as Record<string, any>;
	assert.equal(report.environment.platform, "windows");
	assert.equal(report.environment.platformSupported, false);
	assert.match(report.readiness.blockers.join("\n"), /Native Windows is not supported/u);
	assert.match(report.readiness.blockers.join("\n"), /WSL2/u);
	assert.equal(report.actions.pi.status, "blocked");
	assert.equal(report.actions.harness.status, "blocked");
	assert.ok(Object.values(report.actions).every((action: any) => action.status !== "supported"));
	assert.equal(readLog(box), "");
});

test("--check detects generic container context without changing Linux support", () => {
	const box = makeSandbox();
	const result = run(box, ["--check", "--json"], "", { container: "podman" });
	assert.equal(result.status, 0, result.stderr);
	const report = JSON.parse(result.stdout) as Record<string, any>;
	assert.equal(report.environment.platform, "linux");
	assert.equal(report.environment.container, "podman");
	assert.equal(readLog(box), "");
});

test("--check reports empty auth.json as not ready and never calls gh auth", () => {
	const box = makeSandbox({ optional: true });
	mkdirSync(box.agentDir, { recursive: true });
	writeFileSync(path.join(box.agentDir, "auth.json"), "{}\n");
	chmodSync(path.join(box.agentDir, "auth.json"), 0o600);
	const result = run(box, ["--check", "--json"]);
	assert.equal(result.status, 0, result.stderr);
	const report = JSON.parse(result.stdout) as Record<string, any>;
	assert.equal(report.config.authPresent, true);
	assert.equal(report.config.authValid, "valid");
	assert.equal(report.config.authReady, false, "an empty auth object is not provider readiness");
	assert.match(report.readiness.warnings.join("\n"), /No Pi credentials detected/u);
	assert.equal(readLog(box), "", "--check must not run gh auth status or another live authentication attempt");
});

test("--check redacts credentials and query tokens from conflicting package sources", () => {
	const box = makeSandbox();
	writeAgentSettings(box, {
		packages: ["git:https://cred-user:cred-pass@example.invalid/advanced-harness-engineering?token=query-secret-9988"],
	});
	const human = run(box, ["--check"]);
	assert.equal(human.status, 0, human.stderr);
	const json = run(box, ["--check", "--json"]);
	assert.equal(json.status, 0, json.stderr);
	for (const output of [human.stdout, json.stdout, json.stderr]) {
		assert.doesNotMatch(output, /cred-user|cred-pass|query-secret-9988/u);
	}
	assert.match(human.stdout, /remote copy/u);
	const report = JSON.parse(json.stdout) as Record<string, any>;
	assert.equal(report.harness.state, "conflict");
	assert.match(report.harness.conflicts.join("\n"), /https:\/\/\*\*\*@example\.invalid/u);
	assert.equal(readLog(box), "");
});

test("declining optional tools never blocks harness setup or runs unapproved installers", () => {
	const box = makeSandbox({ brew: true });
	const result = run(box, [], "y\nn\nn\n");
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
	assert.match(result.stdout, /Install the harness from this local checkout\?/u);
	assert.match(result.stdout, /Install GitHub CLI \(optional prerequisite\) via Homebrew\?/u);
	assert.match(result.stdout, /Install tmux \(optional prerequisite\) via Homebrew\?/u);
	assert.match(result.stdout, /Skipped\./u);
	assert.equal(readLog(box).trim(), `pi install\t${box.checkout}`, "declined optional tools must not run any brew install");
	assert.equal(existsSync(markerPath(box)), true);
});

test("--no-prompt never reads interactive answers or installs without explicit approval", () => {
	const box = makeSandbox({ optional: true });
	const result = run(box, ["--no-prompt"], "y\ny\ny\n");
	assert.equal(result.status, 0, result.stderr);
	assert.doesNotMatch(result.stdout, /Proceed\?/u);
	assert.equal(readLog(box), "");
	assert.equal(existsSync(path.join(box.agentDir, "settings.json")), false);
	assert.equal(existsSync(markerPath(box)), false);

	const approved = run(box, ["--no-prompt", "--install", "harness"], "y\n");
	assert.equal(approved.status, 0, `${approved.stdout}\n${approved.stderr}`);
	assert.doesNotMatch(approved.stdout, /Proceed\?/u);
	assert.equal(readLog(box).trim(), `pi install\t${box.checkout}`);
	assert.equal(existsSync(markerPath(box)), true);
});

test("a crash between install and marker creation never fabricates freshness on rerun", () => {
	const box = makeSandbox();
	const crashed = run(box, ["--install", "harness"], "", { FAKE_PI_WRITE_THEN_FAIL: "1" });
	assert.notEqual(crashed.status, 0);
	assert.match(crashed.stdout, /pi install failed/u);
	assert.equal(existsSync(markerPath(box)), false);
	const settings = JSON.parse(readFileSync(path.join(box.agentDir, "settings.json"), "utf8")) as { packages: string[] };
	assert.deepEqual(settings.packages, [box.checkout]);

	const rerun = run(box, ["--install", "harness"]);
	assert.equal(rerun.status, 0, `${rerun.stdout}\n${rerun.stderr}`);
	assert.match(rerun.stdout, /Harness: already installed/u);
	assert.equal(existsSync(markerPath(box)), false, "an unmarked existing install must not get a synthetic marker");
	assert.equal(readLog(box).trim(), `pi install\t${box.checkout}`, "retry must not duplicate registration");
});

test("malformed or symlinked onboarding markers are preserved and never guessed as fresh", () => {
	const box = makeSandbox();
	mkdirSync(box.agentDir, { recursive: true });
	const malformed = "{not-json\n";
	writeFileSync(markerPath(box), malformed);
	chmodSync(markerPath(box), 0o600);

	const check = run(box, ["--check", "--json"]);
	assert.equal(check.status, 0, check.stderr);
	const report = JSON.parse(check.stdout) as Record<string, any>;
	assert.equal(report.onboarding.exists, true);
	assert.equal(report.onboarding.valid, "invalid");
	assert.equal(report.harness.freshCandidate, false);
	assert.match(report.readiness.warnings.join("\n"), /run \/onboarding manually/u);

	const interactive = run(box, [], "y\ny\n");
	assert.equal(interactive.status, 0, interactive.stderr);
	assert.doesNotMatch(interactive.stdout, /Install .+\?/u, "a malformed marker must suppress fresh-install prompts");
	assert.equal(readFileSync(markerPath(box), "utf8"), malformed);

	const explicit = run(box, ["--install", "harness"]);
	assert.equal(explicit.status, 0, `${explicit.stdout}\n${explicit.stderr}`);
	assert.match(explicit.stdout, /existing .*onboarding\.json preserved/u);
	assert.equal(readFileSync(markerPath(box), "utf8"), malformed);
	assert.equal(readLog(box).trim(), `pi install\t${box.checkout}`);

	const symlinked = makeSandbox();
	mkdirSync(symlinked.agentDir, { recursive: true });
	const target = path.join(symlinked.root, "target.json");
	writeFileSync(target, malformed);
	symlinkSync(target, markerPath(symlinked));
	const symlinkCheck = run(symlinked, ["--check", "--json"]);
	assert.equal(symlinkCheck.status, 0, symlinkCheck.stderr);
	const symlinkReport = JSON.parse(symlinkCheck.stdout) as Record<string, any>;
	assert.equal(symlinkReport.onboarding.exists, true);
	assert.equal(symlinkReport.onboarding.valid, "invalid");
	assert.equal(symlinkReport.harness.freshCandidate, false);
	assert.equal(readFileSync(target, "utf8"), malformed);
});

test("marker creation failure after a verified install reports failure and advertises manual /onboarding", () => {
	const box = makeSandbox();
	installFake(box, "date", "#!/usr/bin/env bash\nexit 1\n");
	const result = run(box, ["--install", "harness"]);
	assert.notEqual(result.status, 0);
	assert.match(result.stdout, /could not create .*onboarding\.json/u);
	assert.match(result.stdout, /run \/onboarding manually/u);
	assert.equal(existsSync(markerPath(box)), false);

	const retry = run(box, ["--install", "harness"]);
	assert.equal(retry.status, 0, `${retry.stdout}\n${retry.stderr}`);
	assert.equal(existsSync(markerPath(box)), false, "a later rerun must not fabricate the marker after a marker write failure");
});

test("project-local registration with a relative local path is recognized without duplicate install", () => {
	const box = makeSandbox();
	writeFileSync(
		path.join(box.checkout, ".pi", "settings.json"),
		`${JSON.stringify({ packages: [".."] })}\n`,
	);
	const result = run(box, ["--install", "harness"]);
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
	assert.match(result.stdout, /Harness installation: installed-project/u);
	assert.equal(readLog(box), "", "relative project registration must not add a duplicate user install");
	assert.equal(existsSync(markerPath(box)), false);
});
