// `bin/devc` had no test harness, and the bugs pinned here share a reason
// why: none of them is visible from the dry run. `cfg_hash` runs *after* the
// dry run has returned, the config stamp is written where only a real run
// reaches it, and the rebuild lock is only observable while a rebuild is in
// flight. So these tests run the real script with `docker`, `devcontainer`,
// `df` and `tmux` stubbed on PATH, against a throwaway project — the artefacts they
// assert on (exit status, the stamp file, what the CLI was actually called with)
// are the ones that were wrong.
//
// Every assertion below traces to a failure reproduced against HEAD of `dev`,
// not to a preference: the suite was run against the pre-fix script and each of
// these tests failed there. Tests added later (the lock's location and key, the
// uid guard, `--no-cache`, `doctor`'s stale report) were mutation-checked: the
// behaviour is removed from a scratch copy of the script and the test turns red.
//
// The lock is keyed on the resolved workspace path and lives under
// `$XDG_STATE_HOME/devc/locks`, so the stubs find it by hashing the
// `--workspace-folder` they were given (`devc-lockprobe` below). That is
// deliberate: a script that keys the lock on the basename again reports
// `no-lock`, and the lock assertions fail rather than quietly probing some
// other file.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { after, test } from "node:test";
import { checkPinnedTools, parseComposeConfig, readToolPins } from "../../../../tools/devcontainer-tools.mjs";

const REPO_ROOT = path.resolve(new URL("../../../..", import.meta.url).pathname);
const DEVC = path.join(REPO_ROOT, "bin/devc");
const PROVIDER_KEYS = ["MISTRAL_API_KEY", "OPENROUTER_API_KEY", "OPENCODE_API_KEY"] as const;
const NO_PROVIDER_ENV = Object.fromEntries(PROVIDER_KEYS.map((key) => [key, "<unset>"]));

// `docker` only has to answer the questions devc asks: is the daemon up, is
// there a container matching this workspace, and what does it publish. A real
// daemon is never involved.
//
// `DEVC_TEST_CONTAINER` is needed for `devc doctor`, whose running-container
// branch (the stale-config report lives in it) is only reached when a container
// is found; without it every project looks stopped and the report is skipped.
const DOCKER_STUB = `#!/usr/bin/env bash
case "\${1:-}" in
info) exit 0 ;;
ps)
	if [ -n "\${DEVC_TEST_CONTAINER:-}" ]; then
		case " $* " in
		*" -q "*) printf 'container-id\\n' ;;
		esac
	fi
	exit 0
	;;
esac
exit 0
`;

// `doctor` counts low disk space alongside project problems. Give `df -Pk /`
// a 100 GiB filesystem so the host's free space cannot change those counts.
const DF_STUB = `#!/usr/bin/env bash
free=\${DEVC_TEST_FREE_GB:-20}
used=$((100 - free))
echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'
echo "sandbox 104857600 $((used * 1024 * 1024)) $((free * 1024 * 1024)) $used% /"
`;

// Is the lock devc uses for this workspace held right now? Keyed the same way
// devc keys it — the first 16 hex characters of the resolved workspace path —
// so a lock keyed on the project's basename reports `no-lock` and the assertions
// that depend on it fail. A separate open asking for LOCK_EX|LOCK_NB succeeds
// exactly when nobody holds it, and the caller's inherited fd 9 counts as
// holding it, which is what makes the tmux probe a pin on the release.
//
// `$1` is the workspace dir, `$2` the log to append one word to:
// `locked`, `unlocked` (nobody holds it), or `no-lock` (no such file).
const LOCKPROBE_STUB = `#!/usr/bin/env bash
key="$(printf '%s' "$1" | sha256sum | cut -c1-16)"
state=no-lock
for f in "$HOME"/.state/devc/locks/devc-*-$key.lock; do
	if [ -e "$f" ]; then
		state=unlocked
		flock -n "$f" true 2>/dev/null || state=locked
	fi
done
printf '%s\\n' "$state" >> "$2"
`;

// The CLI stub records argv as NUL-separated fields. Environment recordings
// contain names, presence, and synthetic-value digests only: raw credential and
// sentinel values never enter test artifacts. Control flags are files below the
// synthetic HOME because the production allowlists deliberately strip DEVC_*.
const DEVCONTAINER_STUB = `#!/usr/bin/env bash
set -u
artifacts="$HOME/.devc-test"
printf '%s\\0' "$@" >> "$artifacts/calls.log"
printf '\\n' >> "$artifacts/calls.log"
record_presence() {
	local key="$1"
	if [ "\${!key+x}" = x ]; then printf '%s=<set>\\n' "$key"; else printf '%s=<unset>\\n' "$key"; fi
}
record_provider() {
	local key="$1" digest
	if [ "\${!key+x}" = x ]; then
		digest="$(printf '%s' "\${!key}" | sha256sum | cut -d' ' -f1)"
		printf '%s=sha256:%s\\n' "$key" "$digest"
	else
		printf '%s=<unset>\\n' "$key"
	fi
}
printf 'BEGIN\\n' >> "$artifacts/env.log"
for key in DEVC_TEST_FILE_SECRET GH_TOKEN APP_TOKEN DEVC_UNKNOWN_SENTINEL RENAMED_CREDENTIAL; do
	record_presence "$key" >> "$artifacts/env.log"
done
for key in MISTRAL_API_KEY OPENROUTER_API_KEY OPENCODE_API_KEY; do
	record_provider "$key" >> "$artifacts/env.log"
done
for key in PATH HOME TERM COLORTERM DEVC_SELF; do
	printf '%s=%s\\n' "$key" "\${!key+x}" >> "$artifacts/env.log"
done
printf 'COMPOSE_PROJECT_NAME=%s\\n' "\${COMPOSE_PROJECT_NAME-<unset>}" >> "$artifacts/env.log"
printf 'END\\n' >> "$artifacts/env.log"
printf 'BEGIN\\n' >> "$artifacts/cli-names.log"
compgen -e | sort | sed 's/^/NAME=/' >> "$artifacts/cli-names.log"
printf 'END\\n' >> "$artifacts/cli-names.log"
if [ -f "$artifacts/exec-fail" ] && [ "\${1:-}" = exec ] && [[ " $* " = *" true "* ]]; then
	exit 1
fi
if [ -f "$artifacts/up-fail" ] && [ "\${1:-}" = up ]; then
	exit 1
fi
workspace=''
prev=''
for arg in "$@"; do
	[ "$arg" = -- ] && break
	[ "$prev" = --workspace-folder ] && workspace="$arg"
	prev="$arg"
done
if [ "\${1:-}" = exec ] && [ -n "$workspace" ]; then
	config="$workspace/.devcontainer/devcontainer.json"
	compact=''
	[ ! -f "$config" ] || compact="$(tr -d '[:space:]' < "$config")"
	printf 'BEGIN\\n' >> "$artifacts/app-env.log"
	for key in MISTRAL_API_KEY OPENROUTER_API_KEY OPENCODE_API_KEY; do
		printf -v mapping '"%s":"\${localEnv:%s}"' "$key" "$key"
		state='<unset>'
		case "$compact" in
		*"$mapping"*) [ "\${!key+x}" != x ] || state='<set>' ;;
		esac
		printf 'APP_%s=%s\\n' "$key" "$state" >> "$artifacts/app-env.log"
	done
	printf 'END\\n' >> "$artifacts/app-env.log"
fi
case " $* " in
*" id -u "*)
	cont_uid="$(id -u)"
	[ ! -f "$artifacts/cont-uid" ] || cont_uid="$(cat "$artifacts/cont-uid")"
	printf '%s\\n' "$cont_uid"
	;;
esac
if [ -n "$workspace" ]; then
	case "\${1:-} $* " in
	"up "*) devc-lockprobe "$workspace" "$artifacts/lock.log" ;;
	*" true "*) devc-lockprobe "$workspace" "$artifacts/lock.log" ;;
	esac
fi
exit 0
`;

// The tmux stub models only a fresh synthetic server. It records distinct
// client, server, global, pane, and wrapper-launch environments without values.
// It also observes the lock fd inherited across exec, pinning lock release.
const TMUX_STUB = `#!/usr/bin/env bash
set -u
artifacts="$HOME/.devc-test"
printf '%s\\0' "$@" >> "$artifacts/calls.log"
printf '\\n' >> "$artifacts/calls.log"
record_presence() {
	local key="$1"
	if [ "\${!key+x}" = x ]; then printf '%s=<set>\\n' "$key"; else printf '%s=<unset>\\n' "$key"; fi
}
record_channel() {
	local channel="$1" key
	local envfile="$artifacts/tmux-$channel.env"
	local namesfile="$artifacts/tmux-$channel.names"
	printf 'BEGIN\\n' >> "$envfile"
	for key in MISTRAL_API_KEY OPENROUTER_API_KEY OPENCODE_API_KEY \\
		DEVC_SAVED_MISTRAL_API_KEY DEVC_SAVED_OPENROUTER_API_KEY DEVC_SAVED_OPENCODE_API_KEY \\
		DEVC_UNKNOWN_SENTINEL RENAMED_CREDENTIAL; do
		record_presence "$key" >> "$envfile"
	done
	for key in PATH HOME TERM COLORTERM DEVC_SELF XDG_CONFIG_HOME; do
		printf '%s=%s\\n' "$key" "\${!key+x}" >> "$envfile"
	done
	printf 'END\\n' >> "$envfile"
	printf 'BEGIN\\n' >> "$namesfile"
	compgen -e | sort | sed 's/^/NAME=/' >> "$namesfile"
	printf 'END\\n' >> "$namesfile"
}
record_channel client
record_channel server
record_channel global
argv=("$@")
workspace=''
for ((i = 0; i < \${#argv[@]}; i++)); do
	if [ "\${argv[$i]}" = __exec ]; then
		workspace="\${argv[$((i + 3))]:-}"
		break
	fi
done
if [ -n "$workspace" ]; then
	devc-lockprobe "$workspace" "$artifacts/session.log"
fi
export TMUX="synthetic,1,0" TMUX_PANE=0
record_channel pane
record_channel wrapper
if [ -f "$artifacts/tmux-exec" ] || [ "\${DEVC_TEST_TMUX_EXEC:-}" = 1 ]; then
	while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done
	[ "$#" -gt 0 ] && shift
	exec "$@"
fi
exit 0
`;

interface Sandbox {
	root: string;
	home: string;
	project: string;
	env: NodeJS.ProcessEnv;
	state: string;
	/** Synthetic HOME-based stub recordings and control flags. */
	artifacts: string;
	/** Trusted synthetic roots file passed through the fixed private wrapper. */
	rootsFile: string;
	/** Add another project under `root/home`; returns its path. */
	addProject: (name: string, base?: string) => string;
	/** The argv of each stubbed CLI invocation, one element per argument. */
	calls: () => string[][];
	/** Lock state seen by the CLI during `up` / the `exec … true` probe. */
	lockCalls: () => string[];
	/** Lock state seen inside the spawned tmux session. */
	sessionLockCalls: () => string[];
	/** Selected process environment seen by the stubbed devcontainer CLI. */
	envCalls: () => string[];
	/** One presence/digest recording per CLI invocation. */
	envCallBlocks: () => string[][];
	/** Read a named synthetic recording without exposing raw values. */
	recording: (name: string) => string[];
	/** Provider and saved-provider variables seen by the tmux launcher. */
	tmuxEnvCalls: () => string[];
	reset: () => void;
}

// Every sandbox root this file creates, removed when the file's tests finish.
const sandboxRoots: string[] = [];

after(() => {
	for (const root of sandboxRoots) {
		rmSync(root, { recursive: true, force: true });
	}
});

function sandbox(): Sandbox {
	const root = realpathSync(mkdtempSync(path.join(tmpdir(), "devc-test-")));
	// A throwaway project per test is the point, but nothing here removes the
	// throwaway: measured, one run of this file left 33 directories and ~2MB in
	// `$TMPDIR` behind it, on every run. Collect the roots and remove them when
	// the file's tests finish — `after` runs even when a test fails.
	sandboxRoots.push(root);
	const home = path.join(root, "home");
	const project = path.join(home, "proj");

	const configDir = path.join(root, "config", "devc");
	mkdirSync(configDir, { recursive: true });
	// Seeding the roots file keeps devc from writing into the real home.
	const rootsFile = path.join(configDir, "roots");
	const roots: string[] = [];
	writeFileSync(rootsFile, "");

	const addProject = (name: string, base: string = home) => {
		const dir = path.join(base, name);
		mkdirSync(path.join(dir, ".devcontainer"), { recursive: true });
		writeFileSync(path.join(dir, ".devcontainer", "devcontainer.json"), "{}\n");
		roots.push(dir);
		writeFileSync(rootsFile, roots.map((dir) => `${dir}\n`).join(""));
		return dir;
	};
	addProject("proj");

	const binDir = path.join(root, "bin");
	mkdirSync(binDir);
	for (const [name, body] of [
		["docker", DOCKER_STUB],
		["devcontainer", DEVCONTAINER_STUB],
		["df", DF_STUB],
		["tmux", TMUX_STUB],
		["devc-lockprobe", LOCKPROBE_STUB],
	] as const) {
		const file = path.join(binDir, name);
		writeFileSync(file, body);
		chmodSync(file, 0o755);
	}

	const tmp = path.join(root, "tmp");
	mkdirSync(tmp, { recursive: true });
	const artifacts = path.join(home, ".devc-test");
	mkdirSync(artifacts, { recursive: true });
	const log = path.join(artifacts, "calls.log");
	const lockLog = path.join(artifacts, "lock.log");
	const sessionLog = path.join(artifacts, "session.log");
	const envLog = path.join(artifacts, "env.log");
	const tmuxEnvLog = path.join(artifacts, "tmux-client.env");
	const state = path.join(home, ".state");

	const env: NodeJS.ProcessEnv = {
		PATH: `${binDir}:/usr/local/bin:/usr/bin:/bin`,
		HOME: home,
		XDG_CONFIG_HOME: path.join(root, "config"),
		XDG_STATE_HOME: state,
		TMPDIR: tmp,
		NO_COLOR: "1",
	};

	const lines = (file: string) =>
		(existsSync(file) ? readFileSync(file, "utf8") : "").split("\n").filter((line) => line.length > 0);
	const reset = () => {
		for (const file of readdirSync(artifacts)) {
			if (/\.(?:log|env|names)$/.test(file)) writeFileSync(path.join(artifacts, file), "");
		}
		for (const file of [log, lockLog, sessionLog, envLog, tmuxEnvLog]) writeFileSync(file, "");
	};
	reset();

	const envCallBlocks = () => {
		const blocks: string[][] = [];
		let current: string[] | undefined;
		for (const line of lines(envLog)) {
			if (line === "BEGIN") current = [];
			else if (line === "END") {
				if (current) blocks.push(current);
				current = undefined;
			} else current?.push(line);
		}
		return blocks;
	};

	return {
		root,
		home,
		project,
		env,
		state,
		artifacts,
		rootsFile,
		addProject,
		// Each recorded argv ends in a NUL, whose split artefact is the empty
		// trailing field; the newline that follows the NUL separates calls.
		calls: () => lines(log).map((line) => line.split("\0").slice(0, -1)),
		lockCalls: () => lines(lockLog),
		sessionLockCalls: () => lines(sessionLog),
		envCalls: () => lines(envLog),
		envCallBlocks,
		recording: (name: string) => lines(path.join(artifacts, name)),
		tmuxEnvCalls: () => lines(tmuxEnvLog),
		reset,
	};
}

const stubFlag = (sb: Sandbox, name: string) => path.join(sb.artifacts, name);
const setStubFlag = (sb: Sandbox, name: string, value = "1") => writeFileSync(stubFlag(sb, name), value);
const clearStubFlag = (sb: Sandbox, name: string) => rmSync(stubFlag(sb, name), { force: true });

function devc(sb: Sandbox, args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
	const result = spawnSync("bash", [DEVC, ...args], {
		env: { ...sb.env, ...extraEnv },
		encoding: "utf8",
	});
	return {
		status: result.status,
		stdout: result.stdout,
		stderr: result.stderr,
	};
}

function assertProviderEnv(sb: Sandbox, expected: Record<string, string>, lines: string[] = sb.envCalls()) {
	const seen = new Set<string>();
	for (const line of lines) {
		const separator = line.indexOf("=");
		const key = line.slice(0, separator);
		if (!PROVIDER_KEYS.includes(key as (typeof PROVIDER_KEYS)[number])) continue;
		seen.add(key);
		const expectedValue = expected[key];
		const wanted = expectedValue === "<unset>" ? "<unset>" : `sha256:${createHash("sha256").update(expectedValue).digest("hex")}`;
		assert.equal(line.slice(separator + 1), wanted, `${key} reached the CLI with the wrong scope`);
	}
	assert.deepEqual([...seen].sort(), [...PROVIDER_KEYS].sort(), "the stub must observe every provider key");
}

function lastEnvCall(sb: Sandbox): string[] {
	const block = sb.envCallBlocks().at(-1);
	assert.ok(block, "the fake CLI must record at least one environment block");
	return block;
}

function assertEveryEnvCall(sb: Sandbox, expected: Record<string, string>) {
	const blocks = sb.envCallBlocks();
	assert.ok(blocks.length > 0, "the fake CLI must record environment blocks");
	for (const block of blocks) assertProviderEnv(sb, expected, block);
}

const INHERITED_PROVIDER_ENV = {
	MISTRAL_API_KEY: "dummy-inherited-mistral",
	OPENROUTER_API_KEY: "dummy-inherited-openrouter",
	OPENCODE_API_KEY: "dummy-inherited-opencode",
};

const encodePayload = (payload: string[]) => payload.map((arg) => {
	const b64 = Buffer.from(arg, "utf8").toString("base64url").replace(/=+$/u, "");
	return `devc-exec-v2-${b64}`;
});
const decodePayload = (payload: string[]) => payload.map((arg) => {
	assert.ok(arg.startsWith("devc-exec-v2-"), "payload bypassed the owned transport");
	const b64 = arg.slice("devc-exec-v2-".length);
	assert.match(b64, /^[A-Za-z0-9_-]*$/u);
	const padding = (4 - b64.length % 4) % 4;
	return Buffer.from(b64 + "=".repeat(padding), "base64url").toString("utf8");
});

function assertStandardExecCall(sb: Sandbox, call: string[], dir: string, payload: string[]) {
	const separator = call.indexOf("--");
	assert.ok(separator > 0);
	assert.deepEqual(call.slice(0, separator), [
		"exec",
		"--workspace-folder", dir,
		"--docker-path", path.join(REPO_ROOT, "bin/devc-docker-exec.py"),
		"--remote-env", "COLORTERM=truecolor",
		"--remote-env", `DEVC_EXEC_ROOTS=${sb.rootsFile}`,
		"--remote-env", `DEVC_EXEC_WORKSPACE=${dir}`,
		"--remote-env", "DEVC_EXEC_TRANSPORT=devc-exec-v2",
		"--remote-env", "DEVC_EXEC_CHECKOUT_KEY=",
		"--remote-env", "DEVC_EXEC_PROJECT=",
		"--remote-env", "DEVC_EXEC_VOLUME=",
		"--remote-env", "DEVC_EXEC_MODE=standard",
		"--remote-env", "DEVC_EXEC_HOST_PORT=",
	]);
	assert.deepEqual(call.slice(separator + 1), encodePayload(payload));
	assert.deepEqual(decodePayload(call.slice(separator + 1)), payload);
}

// The stamp's name, keyed the way devc must key it: the basename only makes the
// file recognisable, and the first 16 hex characters of the resolved workspace
// path distinguish two same-named projects — the same shape as the lock file
// (`devc-<basename>-<key>.lock`; the stamp is `<basename>-<key>.cfgsha`). The
// sanitiser is the lock's `tr -c`, which also maps the newline `basename`
// appends, so the name part carries a trailing underscore (`devc-proj_-<key>.lock`
// has always been spelled that way). A script that keys the stamp on the
// basename alone computes `proj.cfgsha`, which is the name two same-named
// projects both write and both read.
const workspaceKey = (dir: string) =>
	`${(path.basename(dir) + "\n").replace(/[^A-Za-z0-9._-]/g, "_")}-${lockKey(dir)}`;
const stampPath = (sb: Sandbox, dir: string = sb.project) =>
	path.join(sb.state, "devc", `${workspaceKey(dir)}.cfgsha`);
const stamp = (sb: Sandbox, dir: string = sb.project) => readFileSync(stampPath(sb, dir), "utf8").trim();

// sha256 of an empty stream. `cfg_hash` produced exactly this, forever, for any
// project it failed to read — so it is the one value that proves "nothing was
// hashed" rather than "this config was hashed".
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

// A 000 file is readable by root regardless, so the unreadable-file cases cannot
// be constructed there; skip rather than assert something the kernel overrides.
const AS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;
const SKIP_ROOT = AS_ROOT ? "running as root: a 000 file is still readable" : false;

const lockDirOf = (sb: Sandbox) => path.join(sb.state, "devc", "locks");
const lockKey = (dir: string) => createHash("sha256").update(dir).digest("hex").slice(0, 16);

/** The lock file devc created for `dir`, found by the key it must be named for. */
function lockFileFor(sb: Sandbox, dir: string): string {
	assert.ok(existsSync(lockDirOf(sb)), `no lock directory at ${lockDirOf(sb)}: devc took no lock`);
	const match = readdirSync(lockDirOf(sb)).filter((file) => file.endsWith(`-${lockKey(dir)}.lock`));
	assert.deepEqual(match.length, 1, `expected one lock file for ${dir}, found ${match.join(", ") || "none"}`);
	return path.join(lockDirOf(sb), match[0]);
}

/** Every lock file devc has taken, whatever it named them. */
const lockFilesIn = (sb: Sandbox) => (existsSync(lockDirOf(sb)) ? readdirSync(lockDirOf(sb)) : []);

/** Take an exclusive lock on `lockfile` from another process, and wait for it. */
function holdLock(sb: Sandbox, lockfile: string) {
	mkdirSync(path.dirname(lockfile), { recursive: true });
	const ready = path.join(sb.root, `held-${path.basename(lockfile)}`);
	const child = spawn("flock", ["-x", lockfile, "sh", "-c", `echo held > ${ready}; sleep 30`], { stdio: "ignore" });
	const deadline = Date.now() + 5_000;
	while (!existsSync(ready) && Date.now() < deadline) {
		spawnSync("sh", ["-c", "sleep 0.05"]);
	}
	return { child, ready };
}

// `+` marks the argv that would execute, and nothing else: `ensure_up` prints its
// conditional step as a note. So the preview is the last `+` line.
const previewLines = (stderr: string) => stderr.split("\n").filter((line) => line.startsWith("+ "));
const preview = (stderr: string) => (previewLines(stderr).at(-1) ?? "").slice(2).trim();

test("devc: a project without .dockerignore does not abort the run", () => {
	// Before the fix `cfg_hash` ended in `[ -f .dockerignore ] && cat ...`, so
	// the group returned 1, and under `set -e` in a command substitution the
	// whole run died with rc=1 and no output at all.
	const sb = sandbox();
	const run = devc(sb, ["up", "proj"]);
	assert.equal(run.status, 0, `devc up must succeed without .dockerignore; stderr: ${run.stderr}`);
	assert.match(run.stderr, /config is unrecorded/);
	assert.match(stamp(sb), /^[0-9a-f]{64}$/, "the config stamp must still be written");
	const current = devc(sb, ["up", "proj"]);
	assert.equal(current.status, 0, current.stderr);
	assert.match(current.stderr, /is already running/);
});

test("devc: .dockerignore still feeds the config hash when it exists", () => {
	const sb = sandbox();
	assert.equal(devc(sb, ["up", "proj"]).status, 0);
	const without = stamp(sb);

	writeFileSync(path.join(sb.project, ".dockerignore"), "node_modules\n");
	assert.equal(devc(sb, ["up", "proj"]).status, 0);
	const withIgnore = stamp(sb);

	// The point of hashing the ignore file is that a change to it changes what
	// the build context means, so the container has to be reconciled.
	assert.notEqual(withIgnore, without, "a new .dockerignore must change the config hash");

	assert.equal(devc(sb, ["up", "proj"]).status, 0);
	assert.equal(stamp(sb), withIgnore, "the hash must be stable across identical runs");
});

test("devc: a root-style .devcontainer.json is hashed, and editing it moves the hash", () => {
	// `has_devcontainer` accepts a repo-root `.devcontainer.json` as well as
	// `.devcontainer/devcontainer.json`, but `cfg_hash` used to walk only
	// `.devcontainer/`. For the root style it therefore hashed an empty stream
	// (`e3b0c442…`) forever: `ensure_up` never saw a config change and `devc
	// doctor` could never call the container stale.
	const sb = sandbox();
	rmSync(path.join(sb.project, ".devcontainer"), { recursive: true, force: true });
	const rootConfig = path.join(sb.project, ".devcontainer.json");
	writeFileSync(rootConfig, '{"image":"alpine"}\n');

	const first = devc(sb, ["up", "proj"]);
	assert.equal(first.status, 0, `devc up must succeed for the root style; stderr: ${first.stderr}`);
	assert.match(stamp(sb), /^[0-9a-f]{64}$/);
	assert.notEqual(stamp(sb), EMPTY_SHA256, "an empty stream is not a hash of this project's config");
	const base = stamp(sb);

	assert.equal(devc(sb, ["up", "proj"]).status, 0);
	assert.equal(stamp(sb), base, "the hash must be stable across identical runs");

	writeFileSync(rootConfig, '{"image":"ubuntu"}\n');
	const changed = devc(sb, ["up", "proj"]);
	assert.equal(changed.status, 0);
	assert.notEqual(stamp(sb), base, "editing the root .devcontainer.json must change the hash");
	// The hash is only worth having if a change reaches the container.
	assert.match(changed.stderr, /config changed since this container was created; recreating/);
});

test("devc: an unreadable .dockerignore fails loudly, naming the file", { skip: SKIP_ROOT }, () => {
	// Missing and unreadable used to take different silent routes: missing was
	// tolerated (right), unreadable killed the run with rc=1 and no message
	// (wrong, and the same `set -e` shape as the bug the `if` fixed). An
	// unreadable config file means the config is unknown, so devc must say so.
	const sb = sandbox();
	const ignore = path.join(sb.project, ".dockerignore");
	writeFileSync(ignore, "node_modules\n");
	chmodSync(ignore, 0o000);
	try {
		const run = devc(sb, ["up", "proj"]);
		assert.equal(run.status, 1, `an unreadable .dockerignore must fail; stderr: ${run.stderr}`);
		assert.match(run.stderr, /cannot read (\.\/)?\.dockerignore/, "the failure must name the file");
		assert.equal(existsSync(stampPath(sb)), false, "no stamp: nothing was built from a config devc could not read");
		assert.deepEqual(sb.calls(), [], "the CLI must not be reached with an unknown config");
	} finally {
		chmodSync(ignore, 0o644);
	}
});

test("devc: an unreadable .devcontainer file fails loudly instead of hashing what it could read", { skip: SKIP_ROOT }, () => {
	// This one used to leak `cat: … Permission denied` to stderr *and* hash the
	// partial stream, so the next run reported "config changed; recreating" —
	// churn on every run, for a config devc never actually saw.
	const sb = sandbox();
	const cfg = path.join(sb.project, ".devcontainer", "devcontainer.json");
	chmodSync(cfg, 0o000);
	try {
		const run = devc(sb, ["up", "proj"]);
		assert.equal(run.status, 1, `an unreadable config must fail; stderr: ${run.stderr}`);
		assert.match(run.stderr, /cannot read .*devcontainer\.json/, "the failure must name the file");
		assert.equal(existsSync(stampPath(sb)), false, "no stamp for a config that was never fully read");
		assert.deepEqual(sb.calls(), [], "the CLI must not be reached with an unknown config");
	} finally {
		chmodSync(cfg, 0o644);
	}
});

test("devc: dry run prints the fixed clean exec wrapper and preserves argv", () => {
	const sb = sandbox();
	const previewRun = devc(sb, ["proj", "--", "echo", "hi"], { DEVC_DRY_RUN: "1" });
	assert.equal(previewRun.status, 0);
	assert.equal(previewLines(previewRun.stderr).length, 1, "only the real argv wears the `+` prefix");
	const printed = preview(previewRun.stderr);
	assert.match(printed, /^env -i .* \S*devc __exec .* -- echo hi$/);
	assert.doesNotMatch(printed, /PI_TRUE_COLOR|GH_TOKEN|APP_TOKEN/);

	// The strongest form of "the preview is the command": run it, and the argv
	// the stub CLI received must be the one the real run produces.
	sb.reset();
	const previewed = spawnSync("bash", ["-c", printed], { env: sb.env, encoding: "utf8" });
	assert.equal(previewed.status, 0);
	const fromPreview = sb.calls().at(-1);

	sb.reset();
	assert.equal(devc(sb, ["proj", "--", "echo", "hi"]).status, 0);
	const fromRealRun = sb.calls().at(-1);

	assert.deepEqual(fromPreview, fromRealRun);
});

test("devc: unscoped host env files are not sourced and secret remote-env is never injected", () => {
	const sb = sandbox();
	const envFile = path.join(sb.root, "config", "devc", "env");
	writeFileSync(
		envFile,
		"DEVC_TEST_FILE_SECRET=from-file\nGH_TOKEN=file-token\nAPP_TOKEN=file-app-token\nMISTRAL_API_KEY=file-mistral\nOPENROUTER_API_KEY=file-openrouter\nOPENCODE_API_KEY=file-opencode\n",
	);

	const run = devc(sb, ["proj", "--", "echo", "hi"], {
		DEVC_ENV_FILE: envFile,
		APP_TOKEN: "explicitly-exported-app-token",
		...INHERITED_PROVIDER_ENV,
	});
	assert.equal(run.status, 0, run.stderr);

	const env = sb.envCalls().join("\n");
	assert.match(env, /DEVC_TEST_FILE_SECRET=<unset>/u, "an env file must not become launcher process state");
	assert.match(env, /GH_TOKEN=<unset>/u);
	assert.match(env, /MISTRAL_API_KEY=<unset>/u);
	assert.match(env, /OPENROUTER_API_KEY=<unset>/u);
	assert.match(env, /OPENCODE_API_KEY=<unset>/u);
	assert.match(env, /APP_TOKEN=<unset>/u, "an unrelated exported value must not survive the clean CLI allowlist");
	const argv = (sb.calls().at(-1) ?? []).join(" ");
	assert.doesNotMatch(argv, /PI_TRUE_COLOR|GH_TOKEN|APP_TOKEN|DEVC_TEST_FILE_SECRET|MISTRAL_API_KEY|OPENROUTER_API_KEY|OPENCODE_API_KEY/u, "devc must not turn host values into remote-env arguments");
});

test("devc: finDoc-rag env assignments stay out of the CLI and are never executed", () => {
	const sb = sandbox();
	sb.addProject("finDoc-rag");
	const marker = path.join(sb.root, "must-not-exist");
	const envFile = path.join(sb.root, "config", "devc", "env");
	writeFileSync(
		envFile,
		`export MISTRAL_API_KEY="file-mistral"\nOPENROUTER_API_KEY=file-openrouter\nOPENCODE_API_KEY=file-opencode\nGH_TOKEN=file-gh\nDEVC_TEST_FILE_SECRET=file-secret\ntouch ${marker}\n`,
	);

	const run = devc(sb, ["finDoc-rag", "--", "payload"], { DEVC_ENV_FILE: envFile, ...INHERITED_PROVIDER_ENV });
	assert.equal(run.status, 0, run.stderr);
	const blocks = sb.envCallBlocks();
	assert.ok(blocks.length > 1, "build/up and exec must be distinct CLI calls");
	for (const block of blocks.slice(0, -1)) assertProviderEnv(sb, NO_PROVIDER_ENV, block);
	const execEnv = lastEnvCall(sb);
	assertProviderEnv(sb, NO_PROVIDER_ENV, execEnv);
	assert.ok(execEnv.includes("GH_TOKEN=<unset>"));
	assert.ok(execEnv.includes("DEVC_TEST_FILE_SECRET=<unset>"));
	assert.equal(existsSync(marker), false, "env contents must never execute as shell code");
	assert.ok(!(sb.calls().at(-1) ?? []).join("\0").includes("file-mistral"), "a credential value appeared in argv");
});

test("devc: analytics-agent env assignments stay out of the CLI and treat shell syntax only as data", () => {
	const sb = sandbox();
	sb.addProject("analytics-agent");
	const marker = path.join(sb.root, "must-not-exist");
	const envFile = path.join(sb.root, "config", "devc", "env");
	const literal = `$(touch ${marker})`;
	writeFileSync(
		envFile,
		`MISTRAL_API_KEY=file-mistral\nOPENROUTER_API_KEY='file-openrouter'\nOPENCODE_API_KEY=${literal}\nGH_TOKEN=file-gh\nAPP_TOKEN=file-app\n`,
	);

	const run = devc(sb, ["analytics-agent", "--", "payload"], { DEVC_ENV_FILE: envFile, ...INHERITED_PROVIDER_ENV });
	assert.equal(run.status, 0, run.stderr);
	const blocks = sb.envCallBlocks();
	for (const block of blocks.slice(0, -1)) assertProviderEnv(sb, NO_PROVIDER_ENV, block);
	const execEnv = lastEnvCall(sb);
	assertProviderEnv(sb, NO_PROVIDER_ENV, execEnv);
	assert.ok(execEnv.includes("GH_TOKEN=<unset>"));
	assert.ok(execEnv.includes("APP_TOKEN=<unset>"));
	assert.equal(existsSync(marker), false, "command substitution in an env value must not execute");
});

test("devc: same-name absolute outsiders are rejected before credentials or CLI execution", () => {
	const sb = sandbox();
	const outside = path.join(sb.root, "outside");
	const envFile = path.join(sb.root, "config", "devc", "env");
	writeFileSync(
		envFile,
		"MISTRAL_API_KEY=dummy-file-mistral\nOPENROUTER_API_KEY=dummy-file-openrouter\nOPENCODE_API_KEY=dummy-file-opencode\n",
	);

	for (const name of ["finDoc-rag", "analytics-agent"]) {
		const outsider = path.join(outside, name);
		mkdirSync(path.join(outsider, ".devcontainer"), { recursive: true });
		writeFileSync(path.join(outsider, ".devcontainer", "devcontainer.json"), "{}\n");
		sb.reset();
		const run = devc(sb, ["up", outsider], {
			DEVC_ENV_FILE: envFile,
			DEVC_ROOTS: outsider,
			...INHERITED_PROVIDER_ENV,
		});
		assert.equal(run.status, 1);
		assert.match(run.stderr, /project path is not configured/);
		assert.deepEqual(sb.calls(), []);
		assert.deepEqual(sb.envCalls(), []);
	}
});

test("devc: exact configured app roots never forward inherited provider keys", () => {
	const sb = sandbox();
	const missingEnvFile = path.join(sb.root, "config", "devc", "env");
	for (const name of ["finDoc-rag", "analytics-agent"]) {
		sb.addProject(name);
		for (const args of [["up", name], [name, "--", "payload"]]) {
			sb.reset();
			const run = devc(sb, args, {
				DEVC_ENV_FILE: missingEnvFile,
				...INHERITED_PROVIDER_ENV,
			});
			assert.equal(run.status, 0, run.stderr);
			assertEveryEnvCall(sb, NO_PROVIDER_ENV);
		}
	}
});

test("devc: parent-root children and symlinked outsiders are rejected before credentials or CLI execution", () => {
	const sb = sandbox();
	const parent = path.join(sb.root, "parent");
	const child = path.join(parent, "analytics-agent");
	const outsider = path.join(sb.root, "outside", "analytics-agent");
	const alias = path.join(sb.root, "alias", "analytics-agent");
	for (const dir of [child, outsider]) {
		mkdirSync(path.join(dir, ".devcontainer"), { recursive: true });
		writeFileSync(path.join(dir, ".devcontainer", "devcontainer.json"), "{}\n");
	}
	mkdirSync(path.dirname(alias), { recursive: true });
	symlinkSync(outsider, alias, "dir");
	writeFileSync(path.join(sb.root, "config", "devc", "roots"), `${parent}\n`);
	const envFile = path.join(sb.root, "config", "devc", "env");
	writeFileSync(envFile, "OPENROUTER_API_KEY=dummy-file-openrouter\nOPENCODE_API_KEY=dummy-file-opencode\n");

	for (const candidate of [child, alias]) {
		sb.reset();
		const run = devc(sb, [candidate, "--", "payload"], {
			DEVC_ENV_FILE: envFile,
			DEVC_ROOTS: path.dirname(candidate),
			...INHERITED_PROVIDER_ENV,
		});
		assert.equal(run.status, 1);
		assert.match(run.stderr, /project path is not configured/);
		assert.deepEqual(sb.calls(), []);
		assert.deepEqual(sb.envCalls(), []);
	}
});

test("devc: dry-run parity is by argv element, so argument boundaries survive", () => {
	// The parity check above compared the stub's `$*`, which joins on spaces: an
	// argument holding spaces and two arguments reading as the same string were
	// indistinguishable. Quoting a preview is exactly where that happens, so the
	// stub logs one NUL-terminated field per argument and this compares arrays.
	const sb = sandbox();
	const spaced = "one argument with spaces";
	const previewRun = devc(sb, ["proj", "--", "echo", spaced], { DEVC_DRY_RUN: "1" });
	assert.equal(previewRun.status, 0);
	const printed = preview(previewRun.stderr);

	sb.reset();
	assert.equal(spawnSync("bash", ["-c", printed], { env: sb.env, encoding: "utf8" }).status, 0);
	const fromPreview = sb.calls().at(-1);

	sb.reset();
	assert.equal(devc(sb, ["proj", "--", "echo", spaced]).status, 0);
	const fromRealRun = sb.calls().at(-1);

	assert.deepEqual(fromPreview, fromRealRun, "the preview must re-parse to the argv the real run uses");
	assert.deepEqual(
		decodePayload(fromRealRun?.slice(-2) ?? []),
		["echo", spaced],
		"an argument containing spaces must stay one argument, not be split by the preview",
	);
});

test("devc: the tmux previews are the exec'd argv too", () => {
	const sb = sandbox();

	// Inside tmux: no second session, so the preview is the bare exec.
	const inside = devc(sb, ["proj"], { DEVC_DRY_RUN: "1", TMUX: "/tmp/tmux-test,1,0" });
	assert.equal(inside.status, 0);
	const insidePrinted = preview(inside.stderr);
	assert.match(insidePrinted, /^env -i .* \S*devc __exec .* -- bash -lc /);
	assert.doesNotMatch(insidePrinted, /PI_TRUE_COLOR|GH_TOKEN|APP_TOKEN/);

	sb.reset();
	spawnSync("bash", ["-c", insidePrinted], { env: sb.env, encoding: "utf8" });
	const insidePreview = sb.calls().at(-1);
	sb.reset();
	assert.equal(devc(sb, ["proj"], { TMUX: "/tmp/tmux-test,1,0" }).status, 0);
	assert.deepEqual(insidePreview, sb.calls().at(-1));

	// Outside tmux: the preview is the tmux wrapper around that same exec.
	const outside = devc(sb, ["proj"], { DEVC_DRY_RUN: "1" });
	assert.equal(outside.status, 0);
	const outsidePrinted = preview(outside.stderr);
	assert.match(
		outsidePrinted,
		/^env -i .* tmux -L devc new-session -A -s dev-proj_-[a-f0-9]{16} -- \S*devc __exec .* -- bash -lc /,
	);

	sb.reset();
	spawnSync("bash", ["-c", outsidePrinted], { env: sb.env, encoding: "utf8" });
	const outsidePreview = sb.calls().at(-1);
	sb.reset();
	assert.equal(devc(sb, ["proj"]).status, 0);
	assert.deepEqual(outsidePreview, sb.calls().at(-1));
});

test("devc: an unknown project fails, and never reaches the CLI with an empty path", () => {
	// `die` inside `$( )` in argument position does not abort under `set -e`: the
	// callee just gets "". So `devc rebuild nosuchproj` printed "no project named"
	// and then ran `devcontainer up --workspace-folder ''
	// --remove-existing-container` — recreating the container of whatever
	// directory the user was standing in.
	const sb = sandbox();
	for (const args of [["up", "nosuchproj"], ["rebuild", "nosuchproj"], ["stop", "nosuchproj"], ["doctor", "nosuchproj"]]) {
		sb.reset();
		const run = devc(sb, args);
		assert.equal(run.status, 1, `devc ${args.join(" ")} must fail`);
		assert.match(run.stderr, /no project named 'nosuchproj'/);
		assert.deepEqual(sb.calls(), [], `devc ${args.join(" ")} must not reach the CLI`);
		assert.deepEqual(sb.lockCalls(), []);
	}
});

test("devc: the lock lives in the per-user state dir, not in TMPDIR", () => {
	// `${TMPDIR:-/tmp}/devc-$basename.lock` put the lock in a world-writable
	// directory: another local user could pre-create it, hold it (a denial of
	// service for up to `flock -w 900`) or symlink it to redirect devc's
	// `exec 9>` write. It now sits in the per-user state dir, created 0700.
	const sb = sandbox();
	assert.equal(devc(sb, ["up", "proj"]).status, 0);

	const lockfile = lockFileFor(sb, sb.project);
	assert.equal(path.dirname(lockfile), lockDirOf(sb));
	assert.equal(statSync(lockDirOf(sb)).mode & 0o777, 0o700, "the lock directory must be private to this user");
	assert.equal(
		readdirSync(sb.env.TMPDIR as string).filter((file) => file.endsWith(".lock")).length,
		0,
		"no lock file may be created in TMPDIR",
	);
});

test("devc: two projects that share a basename do not share a lock", () => {
	// The lock was keyed on the basename alone, so `~/a/web` and `~/b/web`
	// serialized against each other for up to `flock -w 900` on work with nothing
	// to do with either — and because `rebuild` takes this lock too, the stall was
	// not limited to `up`.
	const sb = sandbox();
	const a = sb.addProject("web", path.join(sb.home, "a"));
	const b = sb.addProject("web", path.join(sb.home, "b"));
	assert.equal(devc(sb, ["up", a]).status, 0);

	assert.equal(lockFilesIn(sb).length, 1, "the first project's run must have taken exactly one lock");
	const lockA = lockFilesIn(sb)[0];
	const { child, ready } = holdLock(sb, path.join(lockDirOf(sb), lockA));
	try {
		assert.ok(existsSync(ready), "the test could not take the lock it needs");
		sb.reset();
		const run = spawnSync("bash", [DEVC, "up", b], {
			env: sb.env,
			encoding: "utf8",
			timeout: 5_000,
		});
		assert.equal(run.signal, null, "the second project blocked on the first project's lock");
		assert.equal(run.status, 0, `devc up must not wait on an unrelated project; stderr: ${run.stderr}`);
		assert.doesNotMatch(run.stderr, /another devc run holds/);
		assert.deepEqual(
			lockFilesIn(sb).filter((file) => file !== lockA).length,
			1,
			"the second project must have taken a lock file of its own, not the first one",
		);
	} finally {
		child.kill("SIGKILL");
	}
});

test("devc: two projects that share a basename do not share a config stamp", () => {
	// The stamp was `$STATE_DIR/$(basename "$dir").cfgsha`, so `~/a/web` and
	// `~/b/web` wrote one file between them: whichever project ran last owned it,
	// and both `ensure_up`'s stale detection and `doctor`'s stale report then read
	// the other project's hash. Same class as the shared-lock bug, same fix: the
	// file is keyed on the resolved workspace path.
	const sb = sandbox();
	const a = sb.addProject("web", path.join(sb.home, "a"));
	const b = sb.addProject("web", path.join(sb.home, "b"));
	assert.equal(devc(sb, ["up", a]).status, 0);
	assert.equal(devc(sb, ["up", b]).status, 0);

	assert.notEqual(
		stampPath(sb, a),
		stampPath(sb, b),
		"same basename, different root: each project must have its own stamp file",
	);
	assert.match(stamp(sb, a), /^[0-9a-f]{64}$/);
	assert.match(stamp(sb, b), /^[0-9a-f]{64}$/);

	// A shared file does not only misname the stamps, it lets a run write into
	// the record the other project's staleness check reads: A's next `up` would
	// reconcile against B's last-written hash. So running `up` for one project
	// again must leave the other's stamp byte-identical.
	const stampB = readFileSync(stampPath(sb, b));
	assert.equal(devc(sb, ["up", a]).status, 0);
	assert.deepEqual(readFileSync(stampPath(sb, b)), stampB, "running up for A must leave B's stamp byte-identical");
});

test("devc: a stale same-basename sibling recreates its own container and not its sibling's stamp", () => {
	// The cross-contamination `up` direction: B's config changes, so B must be
	// recreated — and A's stamp, the record of what A's container was built
	// from, must not move in the process. With one shared file, B's write
	// replaced it and A's next run then read B's hash.
	const sb = sandbox();
	const a = sb.addProject("web", path.join(sb.home, "a"));
	const b = sb.addProject("web", path.join(sb.home, "b"));
	assert.equal(devc(sb, ["up", a]).status, 0);
	assert.equal(devc(sb, ["up", b]).status, 0);

	const stampA = readFileSync(stampPath(sb, a));
	writeFileSync(path.join(b, ".devcontainer", "devcontainer.json"), '{"image":"other"}\n');
	const run = devc(sb, ["up", b]);
	assert.equal(run.status, 0, run.stderr);
	assert.match(run.stderr, /config changed since this container was created; recreating/);
	assert.deepEqual(readFileSync(stampPath(sb, a)), stampA, "recreating B must not disturb A's stamp");

	// And the other way round.
	const stampB = readFileSync(stampPath(sb, b));
	writeFileSync(path.join(a, ".devcontainer", "devcontainer.json"), '{"image":"third"}\n');
	const runA = devc(sb, ["up", a]);
	assert.equal(runA.status, 0, runA.stderr);
	assert.match(runA.stderr, /config changed since this container was created; recreating/);
	assert.deepEqual(readFileSync(stampPath(sb, b)), stampB, "recreating A must not disturb B's stamp");
});

test("devc: a same-basename sibling's stamp cannot make devc leave a stale container running", () => {
	// The silent half of the shared stamp: with one file for both projects, the
	// sibling's last write can equal this project's config hash exactly — here
	// both configs end up identical — and `ensure_up` then reports "already
	// running" for a container built from an older config, never recreating it.
	// The loud half (an unrelated hash) recreates by accident; this is the one
	// that fails silently.
	const sb = sandbox();
	const a = sb.addProject("web", path.join(sb.home, "a"));
	const b = sb.addProject("web", path.join(sb.home, "b"));
	// Both configs start identical, so one shared stamp is indistinguishable
	// from either project's own.
	assert.equal(devc(sb, ["up", a]).status, 0);
	assert.equal(devc(sb, ["up", b]).status, 0);

	writeFileSync(path.join(b, ".devcontainer", "devcontainer.json"), '{"image":"other"}\n');
	assert.equal(devc(sb, ["up", b]).status, 0); // recreates B; the shared file now holds B's new hash
	writeFileSync(path.join(a, ".devcontainer", "devcontainer.json"), '{"image":"other"}\n'); // A's config becomes identical to B's
	const run = devc(sb, ["up", a]);
	assert.equal(run.status, 0, run.stderr);
	assert.match(
		run.stderr,
		/config changed since this container was created; recreating/,
		"A's container was built from the old config; a sibling's stamp must not pass for its own",
	);
});

test("devc: rebuild writes the keyed stamp and leaves its sibling's alone", () => {
	// `cmd_rebuild` wrote `$STATE_DIR/$(basename "$dir").cfgsha` too, so a
	// rebuild claimed the sibling's container as freshly rebuilt from this
	// project's config.
	const sb = sandbox();
	const a = sb.addProject("web", path.join(sb.home, "a"));
	const b = sb.addProject("web", path.join(sb.home, "b"));
	// Distinct configs, so the two hashes differ and a shared file cannot pass
	// for both.
	writeFileSync(path.join(b, ".devcontainer", "devcontainer.json"), '{"image":"other"}\n');
	assert.equal(devc(sb, ["up", a]).status, 0);
	assert.equal(devc(sb, ["up", b]).status, 0);

	const stampB = readFileSync(stampPath(sb, b));
	assert.equal(devc(sb, ["rebuild", a]).status, 0);
	assert.match(stamp(sb, a), /^[0-9a-f]{64}$/, "a real rebuild updates the project's own stamp");
	assert.deepEqual(readFileSync(stampPath(sb, b)), stampB, "rebuilding A must not rewrite B's stamp");
});

test("devc: a dry-run rebuild does not queue behind a held lock", () => {
	// The lock waits up to `flock -w 900` in silence. A preview that blocks there
	// prints nothing for fifteen minutes, which reads as a hang — and a dry run
	// holds the lock for nothing, so it takes none.
	const sb = sandbox();
	assert.equal(devc(sb, ["up", "proj"]).status, 0);
	const { child, ready } = holdLock(sb, lockFileFor(sb, sb.project));
	try {
		assert.ok(existsSync(ready), "the test could not take the lock it needs");
		const run = spawnSync("bash", [DEVC, "rebuild", "proj"], {
			env: { ...sb.env, DEVC_DRY_RUN: "1" },
			encoding: "utf8",
			timeout: 5_000,
		});
		assert.equal(run.signal, null, "the dry run was killed by the timeout: it blocked on the lock");
		assert.equal(run.status, 0);
		assert.match(run.stderr, /would recreate the container/);
	} finally {
		child.kill("SIGKILL");
	}
});

test("devc: rebuild holds the project lock while it replaces the container", () => {
	// Before the fix `cmd_rebuild` never called `lock_project`, so a rebuild and
	// a concurrent `devc up`/attach could interleave on the same container.
	const sb = sandbox();
	const run = devc(sb, ["rebuild", "proj"]);
	assert.equal(run.status, 0, `rebuild must succeed; stderr: ${run.stderr}`);
	assert.deepEqual(sb.lockCalls(), ["locked"], "the CLI must see the lock held during `up`");
	assert.match(stamp(sb), /^[0-9a-f]{64}$/, "a real rebuild updates the stamp");
});

test("devc: rebuild --no-cache reaches the CLI as --build-no-cache", () => {
	// devc's spelling is not the CLI's, and the mapping is one line that nothing
	// exercised: passing `--no-cache` through would make the CLI reject the
	// rebuild, and dropping it would silently rebuild from a warm cache.
	const sb = sandbox();
	assert.equal(devc(sb, ["rebuild", "proj"]).status, 0);
	const plain = sb.calls().at(-1) ?? [];
	assert.equal(plain[0], "up");
	assert.ok(plain.includes("--remove-existing-container"));
	assert.ok(!plain.includes("--build-no-cache"), "a plain rebuild must not discard the cache");

	sb.reset();
	assert.equal(devc(sb, ["rebuild", "proj", "--no-cache"]).status, 0);
	const noCache = sb.calls().at(-1) ?? [];
	assert.ok(noCache.includes("--build-no-cache"), `--no-cache must become --build-no-cache; got ${noCache.join(" ")}`);
	assert.ok(!noCache.includes("--no-cache"), "devc's own spelling must not be passed through");

	const previewRun = devc(sb, ["rebuild", "proj", "--no-cache"], { DEVC_DRY_RUN: "1" });
	assert.match(previewRun.stderr, /\+ env -i .* devcontainer up .*--build-no-cache/);
});

test("devc: a container running as a different uid is refused, and nothing attaches", () => {
	// The uid guard is the fix the skill calls "the fix, not an obstacle": a
	// container user that does not match the host leaves the bind-mounted repo
	// unwritable, and container setup could chown the host checkout.
	const sb = sandbox();
	setStubFlag(sb, "cont-uid", "9999");
	const run = devc(sb, ["proj"]);
	assert.equal(run.status, 1, "devc must refuse rather than attach");
	assert.match(run.stderr, /runs as uid 9999 but this host user is uid \d+/);
	assert.match(run.stderr, /container setup could chown your checkout/);
	assert.match(run.stderr, /Do not pass --update-remote-user-uid-default never/);
	assert.deepEqual(
		sb.calls().filter((call) => call[0] === "tmux" || call.includes("bash")),
		[],
		"nothing may attach to a container with the wrong uid",
	);
	assert.deepEqual(sb.sessionLockCalls(), [], "no session may be spawned");
});

test("devc doctor counts low disk space only below 15G free", () => {
	const sb = sandbox();
	const low = devc(sb, ["doctor", "proj"], { DEVC_TEST_FREE_GB: "14" });
	assert.equal(low.status, 0, low.stderr);
	assert.match(low.stdout, /14G free on \//);
	assert.match(low.stdout, /under 15G free/);
	assert.match(low.stdout, /1 item\(s\) need attention/);

	const enough = devc(sb, ["doctor", "proj"], { DEVC_TEST_FREE_GB: "15" });
	assert.equal(enough.status, 0, enough.stderr);
	assert.match(enough.stdout, /15G free on \//);
	assert.doesNotMatch(enough.stdout, /under 15G free/);
	assert.match(enough.stdout, /nothing blocking/);
});

test("devc doctor reports a stale container, and only once the config moved", () => {
	// This is the failure the config-stamp fix exists for: `devcontainer up` on
	// 0.90 reports success and leaves the old container in place when the config
	// changed, so `doctor` is where a user finds out — and nothing asserted it.
	const sb = sandbox();
	assert.equal(devc(sb, ["up", "proj"]).status, 0);

	const fresh = devc(sb, ["doctor", "proj"], { DEVC_TEST_CONTAINER: "1" });
	assert.equal(fresh.status, 0, fresh.stderr);
	assert.match(fresh.stdout, /running    container uid \d+, host uid \d+/);
	assert.doesNotMatch(fresh.stdout, /stale /, "a container built from this config is not stale");
	assert.match(fresh.stdout, /nothing blocking/, "a current container is not a problem to count");

	writeFileSync(path.join(sb.project, ".devcontainer", "devcontainer.json"), '{"image":"other"}\n');
	const stale = devc(sb, ["doctor", "proj"], { DEVC_TEST_CONTAINER: "1" });
	assert.equal(stale.status, 0, stale.stderr);
	assert.match(stale.stdout, /stale      devcontainer config changed; devc up will recreate it/);
	// A stale container printed a line but was never counted, so the report ended
	// with "nothing blocking" — the same contradiction between detail and summary
	// the root-style skip was. The summary's own wording is "item(s) need
	// attention", which a stale container is: `devc up` fixes it, but it is not
	// current.
	assert.match(stale.stdout, /1 item\(s\) need attention/);
	assert.doesNotMatch(stale.stdout, /nothing blocking/, "a stale container is not nothing");
});

test("devc doctor reports a root-style .devcontainer.json project, current and stale", () => {
	// `doctor` built its config path as `.devcontainer/devcontainer.json` and
	// skipped the project when that file was missing. A repo-root
	// `.devcontainer.json` is a project everywhere else — `has_devcontainer`
	// accepts it, `projects` lists it, `find_project` resolves it and `cfg_hash`
	// hashes it — so the skip meant doctor never examined it: no uid comparison,
	// no stale report, and "nothing blocking" for a container it never looked at.
	const sb = sandbox();
	rmSync(path.join(sb.project, ".devcontainer"), { recursive: true, force: true });
	const rootConfig = path.join(sb.project, ".devcontainer.json");
	writeFileSync(rootConfig, '{"image":"alpine"}\n');

	const up = devc(sb, ["up", "proj"]);
	assert.equal(up.status, 0, `devc up must succeed for the root style; stderr: ${up.stderr}`);

	const fresh = devc(sb, ["doctor", "proj"], { DEVC_TEST_CONTAINER: "1" });
	assert.equal(fresh.status, 0, fresh.stderr);
	assert.ok(
		fresh.stdout.includes(`proj ${sb.project}`),
		`doctor must print a section for the root-style project; stdout: ${fresh.stdout}`,
	);
	assert.match(fresh.stdout, /running    container uid \d+, host uid \d+/);
	assert.doesNotMatch(fresh.stdout, /stale {6}/, "a container built from this config is not stale");

	// `devc doctor` with no name iterates `projects()` instead of `find_project`;
	// both paths reach the same per-project section, so pin both.
	const all = devc(sb, ["doctor"], { DEVC_TEST_CONTAINER: "1" });
	assert.equal(all.status, 0, all.stderr);
	assert.ok(
		all.stdout.includes(`proj ${sb.project}`),
		`devc doctor must list the root-style project; stdout: ${all.stdout}`,
	);

	writeFileSync(rootConfig, '{"image":"ubuntu"}\n');
	const stale = devc(sb, ["doctor", "proj"], { DEVC_TEST_CONTAINER: "1" });
	assert.equal(stale.status, 0, stale.stderr);
	assert.match(stale.stdout, /stale      devcontainer config changed; devc up will recreate it/);
});

test("devc doctor reads a same-basename project's own stamp, not its sibling's", () => {
	// `doctor`'s stale report read `$STATE_DIR/$name.cfgsha` as well, so a
	// sibling with the same basename could flag this project stale when it is
	// not — the read half must be keyed like the write half, or a half-fix
	// leaves `doctor` reading the old shared path.
	const sb = sandbox();
	const a = sb.addProject("web", path.join(sb.home, "a"));
	const b = sb.addProject("web", path.join(sb.home, "b"));
	// Distinct configs, so the two hashes differ; A runs last, so a shared file
	// would hold A's hash when B is examined.
	writeFileSync(path.join(b, ".devcontainer", "devcontainer.json"), '{"image":"other"}\n');
	assert.equal(devc(sb, ["up", b]).status, 0);
	assert.equal(devc(sb, ["up", a]).status, 0);

	// B is current: a sibling's hash must not flag it stale.
	const fresh = devc(sb, ["doctor", b], { DEVC_TEST_CONTAINER: "1" });
	assert.equal(fresh.status, 0, fresh.stderr);
	assert.match(fresh.stdout, /running    container uid \d+, host uid \d+/);
	assert.doesNotMatch(fresh.stdout, /stale /, "a sibling's hash must not call this project stale");

	// Its own stale stamp must still be reported: keying the read must not
	// break the report the single-project test pins.
	writeFileSync(path.join(b, ".devcontainer", "devcontainer.json"), '{"image":"third"}\n');
	const stale = devc(sb, ["doctor", b], { DEVC_TEST_CONTAINER: "1" });
	assert.equal(stale.status, 0, stale.stderr);
	assert.match(stale.stdout, /stale      devcontainer config changed; devc up will recreate it/);
});

test("devc doctor reads a root-style .devcontainer.json for its per-config checks", () => {
	// Choosing `dc` from the layout is the half a membership-only fix leaves out:
	// with `dc` still hard-coded to the directory form, the section prints and the
	// uid/stale checks run, but every check that greps the config reads a file
	// that does not exist and silently finds nothing. Docker-in-docker is the
	// cheapest of those to observe, and this is the only test whose config the
	// privileged check reads.
	const sb = sandbox();
	rmSync(path.join(sb.project, ".devcontainer"), { recursive: true, force: true });
	const rootConfig = path.join(sb.project, ".devcontainer.json");
	writeFileSync(rootConfig, '{"image":"alpine","features":{"docker-in-docker":{}}}\n');

	assert.equal(devc(sb, ["up", "proj"]).status, 0);

	const doctor = devc(sb, ["doctor", "proj"], { DEVC_TEST_CONTAINER: "1" });
	assert.equal(doctor.status, 0, doctor.stderr);
	assert.match(
		doctor.stdout,
		/privileged  Docker-in-Docker feature/,
		`doctor must read the root config; stdout: ${doctor.stdout}`,
	);
});

test("devc doctor does not reassure a stale container with its sibling's stamp", () => {
	// The silent half for `doctor`: the sibling's last write can equal this
	// project's config hash (both configs end up identical), and a shared file
	// then makes `doctor` skip the stale report for a container built from an
	// older config.
	const sb = sandbox();
	const a = sb.addProject("web", path.join(sb.home, "a"));
	const b = sb.addProject("web", path.join(sb.home, "b"));
	// Both configs start identical, so one shared stamp is indistinguishable
	// from either project's own.
	assert.equal(devc(sb, ["up", a]).status, 0);
	assert.equal(devc(sb, ["up", b]).status, 0);

	writeFileSync(path.join(b, ".devcontainer", "devcontainer.json"), '{"image":"other"}\n');
	assert.equal(devc(sb, ["up", b]).status, 0); // recreates B; the shared file now holds B's new hash
	writeFileSync(path.join(a, ".devcontainer", "devcontainer.json"), '{"image":"other"}\n'); // A's config becomes identical to B's
	const run = devc(sb, ["doctor", a], { DEVC_TEST_CONTAINER: "1" });
	assert.equal(run.status, 0, run.stderr);
	assert.match(
		run.stdout,
		/stale      devcontainer config changed; devc up will recreate it/,
		"A's container was built from the old config; its own stamp must say so",
	);
});

test("devc: a dry-run rebuild executes nothing and writes no stamp", () => {
	// The stamp is the claim "this container was built from this config". A dry
	// run writes none, or `devc doctor` reports a stale container as current.
	const sb = sandbox();
	const run = devc(sb, ["rebuild", "proj"], { DEVC_DRY_RUN: "1" });
	assert.equal(run.status, 0);
	assert.deepEqual(sb.calls(), [], "dry run must not call the CLI");
	assert.deepEqual(sb.lockCalls(), []);
	assert.equal(existsSync(lockDirOf(sb)), false, "dry run must not create, let alone take, a lock");
	assert.equal(existsSync(stampPath(sb)), false, "dry run must not write the config stamp");
	assert.match(run.stderr, /\+ env -i .* devcontainer up .*--remove-existing-container/);
	// A dry run states a conditional, not a fact: the container is still there.
	assert.match(run.stderr, /would recreate the container/);
	assert.doesNotMatch(run.stderr, /^recreating the container/m);
});

test("devc: the lock is released before an interactive session attaches", () => {
	// #104: the lock fd survived `exec tmux`, so the session held the project lock
	// for as long as it lived and every later devc run for that project died on
	// `flock -w 900`. The promise is in the skill; this is the pin. The tmux stub
	// inherits fd 9 through the exec, so it can answer directly: the lock must be
	// held during the build-time half of the run, and acquirable inside the
	// session.
	const sb = sandbox();
	const run = devc(sb, ["proj"]);
	assert.equal(run.status, 0, `attach must succeed; stderr: ${run.stderr}`);
	assert.ok(sb.lockCalls().length > 0, "the ensure probe must observe the project lock");
	assert.ok(sb.lockCalls().every((state) => state === "locked"), "the lock must be held while the container is being ensured");
	assert.deepEqual(sb.sessionLockCalls(), ["unlocked"], "the exec'd session must not inherit the held lock");
	// The stub's `$@` is the argv after the program name, which the kernel supplies.
	assert.match((sb.calls().at(-1) ?? []).join(" "), /^-L devc new-session -A -s dev-proj_-[a-f0-9]{16} -- /);
});

test("devc: tmux and the CLI receive no provider values; only the final adapter may reload them", () => {
	const sb = sandbox();
	sb.addProject("analytics-agent");
	const envFile = path.join(sb.root, "config", "devc", "env");
	writeFileSync(
		envFile,
		"MISTRAL_API_KEY=dummy-file-mistral\nOPENROUTER_API_KEY=dummy-file-openrouter\nOPENCODE_API_KEY=dummy-file-opencode\nGH_TOKEN=dummy-file-gh\n",
	);

	setStubFlag(sb, "tmux-exec");
	const run = devc(sb, ["analytics-agent"], {
		DEVC_ENV_FILE: envFile,
		...INHERITED_PROVIDER_ENV,
		GH_TOKEN: "dummy-inherited-gh",
	});
	assert.equal(run.status, 0, run.stderr);
	assertProviderEnv(sb, NO_PROVIDER_ENV, sb.tmuxEnvCalls());
	for (const line of sb.tmuxEnvCalls().filter((line) => line.startsWith("DEVC_SAVED_"))) {
		assert.match(line, /=<unset>$/u, "saved provider values must not be smuggled through tmux under another name");
	}
	assertProviderEnv(sb, NO_PROVIDER_ENV, lastEnvCall(sb));
});

test("devc: tmux caller uses exact socket, fixed __exec argv, and same-basename path identities", () => {
	const sb = sandbox();
	const a = sb.addProject("web", path.join(sb.home, "a"));
	const b = sb.addProject("web", path.join(sb.home, "b"));
	assert.equal(devc(sb, [a]).status, 0);
	const sessionA = sb.calls().at(-1) ?? [];
	assert.equal(devc(sb, [b]).status, 0);
	const sessionB = sb.calls().at(-1) ?? [];
	const names = [sessionA, sessionB].map((args) => {
		assert.deepEqual(args.slice(0, 5), ["-L", "devc", "new-session", "-A", "-s"]);
		const name = args[5];
		assert.match(name, /^dev-web_-[a-f0-9]{16}$/);
		const marker = args.indexOf("__exec");
		assert.ok(marker > 0, "the tmux caller must invoke the fixed private operation");
		assert.equal(args[marker - 1], DEVC);
		assert.equal(args[marker + 1], sb.rootsFile);
		assert.equal(args[marker + 2], path.join(sb.root, "config", "devc", "env"));
		assert.equal(args[marker + 4], "--");
		assert.deepEqual(args.slice(marker + 5, marker + 7), ["bash", "-lc"]);
		assert.equal(args.slice(marker + 5).length, 3, "only bash, -lc, and the fixed remote script are payload");
		assert.ok(!args.includes("--workspace-folder"), "workspace options belong only to the rebuilt CLI argv");
		return name;
	});
	assert.equal(names[0], `dev-${workspaceKey(a)}`);
	assert.equal(names[1], `dev-${workspaceKey(b)}`);
	assert.notEqual(names[0], names[1], "equal basenames must have distinct canonical-path sessions");
});

test("devc: __exec fixed argv transports every payload byte and keeps credentials out of the CLI", () => {
	const sb = sandbox();
	const dir = sb.addProject("analytics-agent");
	const outsider = path.join(sb.root, "outsider");
	mkdirSync(path.join(outsider, ".devcontainer"), { recursive: true });
	writeFileSync(path.join(outsider, ".devcontainer", "devcontainer.json"), "{}\n");
	const envFile = path.join(sb.root, "config", "devc", "env");
	const approved = ["dummy-exec-openrouter", "dummy-exec-opencode"];
	writeFileSync(envFile, `OPENROUTER_API_KEY=${approved[0]}\nOPENCODE_API_KEY=${approved[1]}\nDEVC_UNKNOWN_SENTINEL=dummy-file-unknown\n`);
	const payload = [
		"payload-command",
		"",
		"   ",
		"single' double\"",
		"$(touch should-not-run)",
		"; * ? $HOME `id`",
		"non-ASCII-π-🔐",
		"--workspace-folder",
		outsider,
		"--config",
		"--",
		"--docker-path",
		"--remote-env",
	];
	const run = devc(sb, ["__exec", sb.rootsFile, envFile, dir, "--", ...payload], {
		DEVC_UNKNOWN_SENTINEL: "dummy-unknown-exec-sentinel",
		RENAMED_CREDENTIAL: "dummy-renamed-exec-sentinel",
		...INHERITED_PROVIDER_ENV,
	});
	assert.equal(run.status, 0, run.stderr);
	const call = sb.calls().at(-1) ?? [];
	assertStandardExecCall(sb, call, dir, payload);
	const separator = call.indexOf("--");
	assert.equal(call.slice(0, separator).filter((arg) => arg === "--workspace-folder").length, 1, "exactly one wrapper-owned workspace option");
	assert.equal(decodePayload(call.slice(separator + 1)).filter((arg) => arg === "--workspace-folder").length, 1, "the payload option remains data");
	assert.equal(call[call.indexOf("--workspace-folder") + 1], dir);
	const argv = call.join("\0");
	for (const value of [...approved, ...Object.values(INHERITED_PROVIDER_ENV), "dummy-unknown-exec-sentinel", "dummy-renamed-exec-sentinel"]) {
		assert.ok(!argv.includes(value), "a credential value appeared in CLI argv");
		assert.ok(!run.stdout.includes(value) && !run.stderr.includes(value), "a credential value appeared in process output");
	}
	assertProviderEnv(sb, NO_PROVIDER_ENV, lastEnvCall(sb));
	for (const key of ["DEVC_UNKNOWN_SENTINEL", "RENAMED_CREDENTIAL"]) {
		const line = sb.envCalls().findLast((entry) => entry.startsWith(`${key}=`));
		assert.ok(line?.endsWith("=<unset>"), `${key} reached the clean CLI environment`);
	}
});

test("devc: public exec argv has a separator and cannot retarget the workspace", () => {
	const sb = sandbox();
	const outsider = path.join(sb.root, "outsider");
	const payload = ["payload", "", "two words", "--workspace-folder", outsider, "--config", "--", "π"];
	const run = devc(sb, ["proj", "--", ...payload]);
	assert.equal(run.status, 0, run.stderr);
	assertStandardExecCall(sb, sb.calls().at(-1) ?? [], sb.project, payload);
});

test("devc: __exec rejects outsiders, symlink escapes, siblings, and pre-separator options before CLI execution", () => {
	const sb = sandbox();
	const authorized = sb.addProject("analytics-agent");
	const envFile = path.join(sb.root, "config", "devc", "env");
	writeFileSync(envFile, "OPENROUTER_API_KEY=dummy-negative-openrouter\nOPENCODE_API_KEY=dummy-negative-opencode\n");
	const outsider = path.join(sb.root, "outside", "analytics-agent");
	const sibling = path.join(sb.root, "sibling", "analytics-agent");
	for (const dir of [outsider, sibling]) {
		mkdirSync(path.join(dir, ".devcontainer"), { recursive: true });
		writeFileSync(path.join(dir, ".devcontainer", "devcontainer.json"), "{}\n");
	}
	const alias = path.join(sb.root, "alias");
	symlinkSync(outsider, alias, "dir");
	const missingRoots = path.join(sb.root, "missing-roots");
	const cases = [
		["__exec", sb.rootsFile, envFile, outsider, "--", "cmd"],
		["__exec", sb.rootsFile, envFile, alias, "--", "cmd"],
		["__exec", sb.rootsFile, envFile, sibling, "--", "cmd"],
		["__exec", sb.rootsFile, envFile, authorized, "--workspace-folder", outsider, "--", "cmd"],
		["__exec", "--config", envFile, authorized, "--", "cmd"],
		["__exec", sb.rootsFile, envFile, authorized, "--docker-path", outsider, "--", "cmd"],
		["__exec", sb.rootsFile, envFile, authorized, "--remote-env", "PAYLOAD=data", "--", "cmd"],
		["__exec", missingRoots, envFile, authorized, "--", "cmd"],
	];
	for (const args of cases) {
		sb.reset();
		const run = devc(sb, args, {
			DEVC_ROOTS: path.dirname(outsider),
			DEVC_UNKNOWN_SENTINEL: "dummy-negative-unknown",
			...INHERITED_PROVIDER_ENV,
		});
		assert.notEqual(run.status, 0, `unsafe private argv was accepted: ${args.slice(0, 4).join(" ")}`);
		assert.deepEqual(sb.calls(), [], "unsafe private argv reached a fake executable");
		assert.deepEqual(sb.envCalls(), [], "unsafe private argv reached environment recording at the CLI");
		assert.ok(!run.stdout.includes("dummy-negative-openrouter") && !run.stderr.includes("dummy-negative-openrouter"));
	}
	assert.equal(existsSync(missingRoots), false, "the private wrapper must not seed a new trust root");
});

test("devc: tmux and CLI use clean allowlists and build/up receives no approved keys", () => {
	const sb = sandbox();
	const dir = sb.addProject("analytics-agent");
	const envFile = path.join(sb.root, "config", "devc", "env");
	writeFileSync(envFile, "OPENROUTER_API_KEY=dummy-clean-openrouter\nOPENCODE_API_KEY=dummy-clean-opencode\n");
	const unknown = "dummy-clean-unknown-sentinel";
	const renamed = "dummy-clean-renamed-sentinel";
	const extraEnv = {
		DEVC_ENV_FILE: envFile,
		DEVC_UNKNOWN_SENTINEL: unknown,
		RENAMED_CREDENTIAL: renamed,
		DEVC_SAVED_OPENROUTER_API_KEY: "dummy-clean-saved-sentinel",
		TERM: "xterm-synthetic",
		COLORTERM: "truecolor",
		...INHERITED_PROVIDER_ENV,
	};
	const up = devc(sb, ["up", "analytics-agent"], extraEnv);
	assert.equal(up.status, 0, up.stderr);
	for (const line of sb.envCalls()) {
		if (/^(?:MISTRAL_API_KEY|OPENROUTER_API_KEY|OPENCODE_API_KEY|DEVC_UNKNOWN_SENTINEL|RENAMED_CREDENTIAL)=/.test(line)) {
			assert.ok(line.endsWith("=<unset>"), "build/up received a credential or unknown carrier");
		}
	}

	sb.reset();
	setStubFlag(sb, "tmux-exec");
	const attach = devc(sb, ["analytics-agent"], extraEnv);
	assert.equal(attach.status, 0, attach.stderr);
	const required = ["PATH", "HOME", "TERM", "COLORTERM", "DEVC_SELF", "XDG_CONFIG_HOME"];
	const automatic = ["PWD", "SHLVL", "_"];
	for (const channel of ["client", "server", "global", "pane", "wrapper"]) {
		const env = sb.recording(`tmux-${channel}.env`);
		assert.ok(env.includes("BEGIN") && env.includes("END"), `${channel} environment was not recorded`);
		for (const line of env) {
			if (/^(?:MISTRAL_API_KEY|OPENROUTER_API_KEY|OPENCODE_API_KEY|DEVC_UNKNOWN_SENTINEL|RENAMED_CREDENTIAL|DEVC_SAVED_)/.test(line)) {
				assert.ok(line.endsWith("=<unset>"), `a credential or unknown carrier reached tmux ${channel}`);
			}
		}
		for (const key of required) {
			assert.ok(env.includes(`${key}=x`), `${key} did not survive the tmux ${channel} allowlist`);
		}
		const allowed = new Set([...required, ...automatic, ...(channel === "pane" || channel === "wrapper" ? ["TMUX", "TMUX_PANE"] : [])]);
		for (const line of sb.recording(`tmux-${channel}.names`)) {
			if (!line.startsWith("NAME=")) continue;
			const name = line.slice(5);
			assert.ok(allowed.has(name), `unexpected ${name} in tmux ${channel} environment`);
		}
	}

	const finalEnv = lastEnvCall(sb);
	assertProviderEnv(sb, NO_PROVIDER_ENV, finalEnv);
	for (const key of ["DEVC_UNKNOWN_SENTINEL", "RENAMED_CREDENTIAL"]) {
		const line = finalEnv.find((entry) => entry.startsWith(`${key}=`));
		assert.ok(line?.endsWith("=<unset>"), `${key} reached the CLI`);
	}
	const cliAllowed = new Set([
		"PATH", "HOME", "TERM", "COLORTERM", "LANG", "LC_ALL", "TMPDIR",
		"XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
		"DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH",
		"COMPOSE_PROJECT_NAME", "COMPOSE_DISABLE_ENV_FILE", "DEVC_REAL_DOCKER",
		"DEVC_ANALYTICS_WORKSPACE", "DEVC_ANALYTICS_CHECKOUT_KEY", "DEVC_ANALYTICS_PROJECT",
		"DEVC_ANALYTICS_VOLUME", "DEVC_ANALYTICS_MODE", "DEVC_ANALYTICS_HOST_PORT", ...automatic,
	]);
	for (const line of sb.recording("cli-names.log")) {
		if (!line.startsWith("NAME=")) continue;
		const name = line.slice(5);
		assert.ok(cliAllowed.has(name), `unexpected ${name} in CLI environment`);
	}
	const values = [unknown, renamed, "dummy-clean-saved-sentinel", "dummy-clean-openrouter", "dummy-clean-opencode", ...Object.values(INHERITED_PROVIDER_ENV)];
	for (const value of values) {
		for (const run of [up, attach]) {
			assert.ok(!run.stdout.includes(value) && !run.stderr.includes(value), "a sentinel appeared in output");
		}
		for (const call of sb.calls()) assert.ok(!call.join("\0").includes(value), "a sentinel appeared in argv");
		for (const file of readdirSync(sb.artifacts)) {
			const recording = readFileSync(path.join(sb.artifacts, file), "utf8");
			assert.ok(!recording.includes(value), `a raw sentinel appeared in ${file}`);
		}
	}
});

test("devc: analytics canonical and alternate workspaces both keep approved values out of the CLI", () => {
	const sb = sandbox();
	const canonical = sb.addProject("analytics-agent");
	const alternate = sb.addProject("analytics-agent", path.join(sb.home, "alternate"));
	const envFile = path.join(sb.root, "config", "devc", "env");
	const values = ["dummy-remote-openrouter", "dummy-remote-opencode"];
	writeFileSync(envFile, `OPENROUTER_API_KEY=${values[0]}\nOPENCODE_API_KEY=${values[1]}\n`);
	const extraEnv = { DEVC_ENV_FILE: envFile, ...INHERITED_PROVIDER_ENV, DEVC_UNKNOWN_SENTINEL: "dummy-remote-unknown" };

	for (const dir of [canonical, alternate]) {
		sb.reset();
		const run = devc(sb, [dir, "--", "payload"], extraEnv);
		assert.equal(run.status, 0, run.stderr);
		assertEveryEnvCall(sb, NO_PROVIDER_ENV);
		for (const call of sb.calls()) {
			assert.ok(call.every((arg) => !/MISTRAL_API_KEY|OPENROUTER_API_KEY|OPENCODE_API_KEY/u.test(arg)), "a provider assignment appeared in CLI argv");
		}
		for (const value of [...values, "dummy-remote-unknown", ...Object.values(INHERITED_PROVIDER_ENV)]) {
			for (const file of readdirSync(sb.artifacts)) {
				assert.ok(!readFileSync(path.join(sb.artifacts, file), "utf8").includes(value), `a raw credential appeared in ${file}`);
			}
		}
	}
});

function makeComposeProject(dir: string) {
	writeFileSync(
		path.join(dir, ".devcontainer", "devcontainer.json"),
		'{"name":"devcontainer","dockerComposeFile":"docker-compose.yml","service":"devcontainer","workspaceFolder":"/workspace"}\n',
	);
	writeFileSync(
		path.join(dir, ".devcontainer", "docker-compose.yml"),
		"services:\n  devcontainer:\n    image: alpine\n    volumes:\n      - deps:/workspace/node_modules\nvolumes:\n  deps:\n",
	);
}

function makeCanonicalAnalyticsProject(sb: Sandbox, dir: string) {
	writeFileSync(
		path.join(dir, ".devcontainer", "devcontainer.json"),
		'{"name":"Analytics Agent","dockerComposeFile":"docker-compose.yml","service":"devcontainer","workspaceFolder":"/workspace"}\n',
	);
	writeFileSync(
		path.join(dir, ".devcontainer", "docker-compose.yml"),
		`name: "\${DEVC_ANALYTICS_PROJECT:?}"
x-devc-identity:
  workspace: "\${DEVC_ANALYTICS_WORKSPACE:?}"
  checkout-key: "\${DEVC_ANALYTICS_CHECKOUT_KEY:?}"
  project: "\${DEVC_ANALYTICS_PROJECT:?}"
  compose-project: "\${COMPOSE_PROJECT_NAME:?}"
  volume: "\${DEVC_ANALYTICS_VOLUME:?}"
  mode: "\${DEVC_ANALYTICS_MODE:?}"
  host-port: "\${DEVC_ANALYTICS_HOST_PORT:?}"
services:
  devcontainer:
    image: alpine
    ports:
      - "127.0.0.1:\${DEVC_ANALYTICS_HOST_PORT:?}:8000"
  postgres:
    image: alpine
    volumes:
      - analytics-postgres:/var/lib/postgresql/data
volumes:
  analytics-postgres:
    name: "\${DEVC_ANALYTICS_VOLUME:?}"
`,
	);
	// The guarded-helper interface belongs to R3. This minimal synthetic helper
	// lets the R5 real-tool probe retain its canonical analytics assertion while
	// R3 validates the complete tuple through devc and direct Compose.
	writeFileSync(
		path.join(dir, ".devcontainer", "compose-identity.py"),
		`#!/usr/bin/env python3
import hashlib
from pathlib import Path
import sys

def argument(name):
    return sys.argv[sys.argv.index(name) + 1]

workspace = Path(argument("--workspace")).resolve()
roots_file = Path(argument("--roots-file")).resolve()
lines = roots_file.read_text(encoding="utf-8").splitlines()
marker = "# devc-analytics-canonical: "
markers = [line[len(marker):] for line in lines if line.startswith(marker)]
entries = [line for line in lines if line and not line.startswith("#")]
if len(markers) != 1 or Path(markers[0]).resolve() != workspace or entries.count(str(workspace)) != 1:
    raise SystemExit("ambiguous synthetic analytics identity")
if Path(__file__).resolve().parent.parent != workspace:
    raise SystemExit("helper and workspace differ")
key = hashlib.sha256(str(workspace).encode("utf-8")).hexdigest()[:32]
for value in (workspace, key, "analytics-agent_devcontainer", "analytics-postgres", "canonical", "8000"):
    print(value)
`,
	);
	writeFileSync(sb.rootsFile, `${readFileSync(sb.rootsFile, "utf8")}# devc-analytics-canonical: ${dir}\n`);
}

function canonicalAnalyticsIdentity(sb: Sandbox, dir: string): NodeJS.ProcessEnv {
	const result = spawnSync("python3", [
		path.join(dir, ".devcontainer", "compose-identity.py"),
		"resolve",
		"--roots-file",
		sb.rootsFile,
		"--workspace",
		dir,
		"--format",
		"lines",
	], { encoding: "utf8", env: sb.env });
	assert.equal(result.status, 0, result.stderr);
	const fields = result.stdout.trim().split("\n");
	assert.equal(fields.length, 6);
	const [workspace, checkoutKey, project, volume, mode, hostPort] = fields;
	assert.equal(workspace, dir);
	assert.equal(project, "analytics-agent_devcontainer");
	assert.equal(volume, "analytics-postgres");
	assert.equal(mode, "canonical");
	assert.equal(hostPort, "8000");
	return {
		DEVC_ANALYTICS_WORKSPACE: workspace,
		DEVC_ANALYTICS_CHECKOUT_KEY: checkoutKey,
		DEVC_ANALYTICS_PROJECT: project,
		DEVC_ANALYTICS_VOLUME: volume,
		DEVC_ANALYTICS_MODE: mode,
		DEVC_ANALYTICS_HOST_PORT: hostPort,
		COMPOSE_PROJECT_NAME: project,
	};
}

function selectedComposeProject(sb: Sandbox) {
	const line = sb.envCalls().filter((entry) => entry.startsWith("COMPOSE_PROJECT_NAME=")).at(-1);
	assert.ok(line, "the devcontainer CLI must observe an explicit Compose project");
	return line.slice("COMPOSE_PROJECT_NAME=".length);
}

function realToolEnvironment(sb: Sandbox): NodeJS.ProcessEnv {
	// Do not inherit host credentials into a real tool process. CI's synthetic
	// DOCKER_CONFIG is only a plugin locator; the loopback endpoint is unused by
	// version and offline config commands.
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH ?? sb.env.PATH,
		HOME: sb.home,
		DOCKER_HOST: "tcp://127.0.0.1:1",
	};
	if (process.env.DOCKER_CONFIG) env.DOCKER_CONFIG = process.env.DOCKER_CONFIG;
	return env;
}

test("devc: Compose selection isolates same-basename checkouts and preserves production identities", () => {
	const sb = sandbox();
	const production = sb.addProject("advanced-harness-engineering");
	const analytics = sb.addProject("analytics-agent");
	const a = sb.addProject("advanced-harness-engineering", path.join(sb.home, "a"));
	const b = sb.addProject("advanced-harness-engineering", path.join(sb.home, "b"));
	for (const dir of [production, analytics, a, b]) makeComposeProject(dir);
	makeCanonicalAnalyticsProject(sb, analytics);

	assert.equal(devc(sb, ["up", production]).status, 0);
	const productionProject = selectedComposeProject(sb);
	assert.equal(productionProject, "advanced-harness-engineering_devcontainer");
	sb.reset();
	assert.equal(devc(sb, ["up", analytics]).status, 0);
	const analyticsProject = selectedComposeProject(sb);
	assert.equal(analyticsProject, "analytics-agent_devcontainer", "the production database stack must keep its Compose identity");
	sb.reset();
	assert.equal(devc(sb, ["up", a]).status, 0);
	const projectA = selectedComposeProject(sb);
	sb.reset();
	assert.equal(devc(sb, ["up", b]).status, 0);
	const projectB = selectedComposeProject(sb);
	assert.notEqual(projectA, productionProject);
	assert.notEqual(projectB, productionProject);
	assert.notEqual(projectA, projectB);
	assert.ok(projectA.includes(lockKey(a)));
	assert.ok(projectB.includes(lockKey(b)));

	const analyticsIdentity = canonicalAnalyticsIdentity(sb, analytics);
	assert.equal(analyticsIdentity.COMPOSE_PROJECT_NAME, analyticsProject);
	const realCli = process.env.DEVC_TEST_REAL_DEVCONTAINER ?? "/usr/bin/devcontainer";
	const realDocker = process.env.DEVC_TEST_REAL_DOCKER ?? "/usr/bin/docker";
	const toolEnv = realToolEnvironment(sb);
	checkPinnedTools({ env: toolEnv, devcontainerPath: realCli, dockerPath: realDocker });
	// Exercise the installed CLI itself, not a reimplementation of its project
	// name function. Its dummy Compose binary stops at the first build call;
	// the argv up to that call proves which project the CLI actually selected.
	const observedA = realCliSelectedProject(sb, realCli, a, projectA);
	const observedB = realCliSelectedProject(sb, realCli, b, projectB);
	const observedProduction = realCliSelectedProject(sb, realCli, production, productionProject);
	const observedAnalytics = realCliSelectedProject(sb, realCli, analytics, analyticsProject, analyticsIdentity);
	assert.equal(observedA, projectA);
	assert.equal(observedB, projectB);
	assert.equal(observedProduction, productionProject);
	assert.equal(observedAnalytics, analyticsProject);

	const volumeProduction = resolvedDependencyVolume(sb, realDocker, production, observedProduction, toolEnv);
	const volumeAnalytics = resolvedDependencyVolume(sb, realDocker, analytics, observedAnalytics, toolEnv, "analytics-postgres", analyticsIdentity);
	const volumeA = resolvedDependencyVolume(sb, realDocker, a, observedA, toolEnv);
	const volumeB = resolvedDependencyVolume(sb, realDocker, b, observedB, toolEnv);
	const repeatedVolumeA = resolvedDependencyVolume(sb, realDocker, a, observedA, toolEnv);
	assert.equal(volumeProduction, `${observedProduction}_deps`, "the canonical AHE dependency volume identity must be preserved");
	assert.equal(volumeAnalytics, "analytics-postgres", "the canonical analytics database volume identity must be preserved");
	assert.equal(volumeA, `${observedA}_deps`);
	assert.equal(volumeB, `${observedB}_deps`);
	assert.equal(repeatedVolumeA, volumeA, "offline resolution must retain the same persistent volume identity");
	for (const volume of [volumeA, volumeB]) {
		assert.notEqual(volume, volumeProduction);
		assert.notEqual(volume, volumeAnalytics);
	}
	assert.notEqual(volumeA, volumeB, "the actual workspace-derived projects must resolve distinct dependency volumes");
});

function resolvedDependencyVolume(
	sb: Sandbox,
	realDocker: string,
	dir: string,
	project: string,
	toolEnv: NodeJS.ProcessEnv,
	volumeKey = "deps",
	identityEnv: NodeJS.ProcessEnv = {},
): string {
	const result = spawnSync(
		realDocker,
		[
			"compose",
			"--env-file",
			"/dev/null",
			"--project-name",
			project,
			"-f",
			path.join(dir, ".devcontainer", "docker-compose.yml"),
			"config",
			"--format",
			"json",
		],
		{
			encoding: "utf8",
			env: { ...toolEnv, ...identityEnv },
		},
	);
	assert.equal(result.error, undefined);
	assert.equal(result.status, 0, result.stderr);
	const config = parseComposeConfig(result.stdout);
	const volume = config.volumes[volumeKey]?.name;
	assert.equal(typeof volume, "string");
	assert.ok(volume.length > 0, "Compose returned an empty dependency volume identity");
	return volume;
}

function realCliSelectedProject(sb: Sandbox, realCli: string, dir: string, project: string, identityEnv: NodeJS.ProcessEnv = {}): string {
	const bin = path.join(sb.root, `real-cli-${lockKey(dir)}`);
	mkdirSync(bin, { recursive: true });
	const log = path.join(sb.root, `real-cli-${lockKey(dir)}.log`);
	const architecture = process.arch === "x64" ? "amd64" : "arm64";
	const docker = `#!/usr/bin/env bash
printf '%s\\0' "$@" >> "$PROBE_LOG"; printf '\\n' >> "$PROBE_LOG"
case "\${1:-}" in
  compose) exit 1 ;;
  version) printf '29.0.0\\n' ;;
  inspect) printf '[{"Id":"sha256:dummy","RepoTags":["alpine:latest"],"Config":{"Env":[],"Cmd":["sh"],"Labels":{}},"Os":"linux","Architecture":"${architecture}"}]\\n' ;;
esac
exit 0
`;
	const composeVersion = readToolPins().dockerCompose;
	const compose = `#!/usr/bin/env bash
printf '%s\\0' "$@" >> "$PROBE_LOG"; printf '\\n' >> "$PROBE_LOG"
if [ "\${1:-}" = version ]; then printf 'Docker Compose version v${composeVersion}\\n'; exit 0; fi
for arg in "$@"; do
	if [ "$arg" = config ]; then
		printf '{"services":{"devcontainer":{"image":"alpine"}},"volumes":{"deps":{}}}\\n'
		exit 0
	fi
done
exit 42
`;
	for (const [name, body] of [["docker", docker], ["docker-compose", compose]] as const) {
		const file = path.join(bin, name);
		writeFileSync(file, body);
		chmodSync(file, 0o755);
	}
	const result = spawnSync(
		realCli,
		[
			"up",
			"--workspace-folder",
			dir,
			"--docker-path",
			path.join(bin, "docker"),
			"--docker-compose-path",
			path.join(bin, "docker-compose"),
		],
		{
			encoding: "utf8",
			env: {
				...sb.env,
				...identityEnv,
				PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
				PROBE_LOG: log,
				COMPOSE_PROJECT_NAME: project,
				DOCKER_CONFIG: path.join(sb.root, "empty-docker-config"),
			},
			timeout: 15_000,
		},
	);
	assert.equal(result.error, undefined);
	assert.equal(result.status, 1, "the dummy Compose build must stop the probe before any daemon mutation");
	const calls = readFileSync(log, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => line.split("\0").slice(0, -1));
	const selected = calls.find((call) => call[0] === "--project-name");
	assert.ok(selected, `the real CLI never selected a Compose project; stderr: ${result.stderr}`);
	return selected[1];
}

test("devc: a stopped stale container is explicitly recreated and a failed recreation keeps the old stamp", () => {
	const sb = sandbox();
	assert.equal(devc(sb, ["up", "proj"]).status, 0);
	const oldStamp = stamp(sb);
	writeFileSync(path.join(sb.project, ".devcontainer", "devcontainer.json"), '{"image":"changed"}\n');
	sb.reset();
	setStubFlag(sb, "exec-fail");
	const run = devc(sb, ["up", "proj"]);
	assert.equal(run.status, 0, run.stderr);
	const up = sb.calls().find((call) => call[0] === "up") ?? [];
	assert.ok(up.includes("--remove-existing-container"), "ordinary up can restart a stopped container with retired mounts");
	assert.notEqual(stamp(sb), oldStamp);

	const migratedStamp = stamp(sb);
	writeFileSync(path.join(sb.project, ".devcontainer", "devcontainer.json"), '{"image":"changed-again"}\n');
	sb.reset();
	setStubFlag(sb, "up-fail");
	const failed = devc(sb, ["up", "proj"]);
	assert.notEqual(failed.status, 0);
	assert.equal(stamp(sb), migratedStamp, "a failed recreation must not claim the new config is active");
});

test("devc: a stopped container without a stamp cannot be blessed by ordinary up", () => {
	const sb = sandbox();
	setStubFlag(sb, "exec-fail");
	const run = devc(sb, ["up", "proj"]);
	assert.equal(run.status, 0, run.stderr);
	assert.match(run.stderr, /stopped container has no config stamp/);
	const up = sb.calls().find((call) => call[0] === "up") ?? [];
	assert.ok(up.includes("--remove-existing-container"));
	assert.match(stamp(sb), /^[0-9a-f]{64}$/);
});
