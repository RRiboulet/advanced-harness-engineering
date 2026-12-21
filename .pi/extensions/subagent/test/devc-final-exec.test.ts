import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const REPO_ROOT = path.resolve(new URL("../../../..", import.meta.url).pathname);
const DEVC = path.join(REPO_ROOT, "bin/devc");
const ADAPTER = path.join(REPO_ROOT, "bin/devc-docker-exec.py");
const REAL_CLI = process.env.DEVC_TEST_REAL_DEVCONTAINER ?? "/usr/bin/devcontainer";
const PROVIDERS = ["MISTRAL_API_KEY", "OPENROUTER_API_KEY", "OPENCODE_API_KEY"] as const;
const VALUES = {
	MISTRAL_API_KEY: "synthetic-final-mistral-never-log",
	OPENROUTER_API_KEY: "synthetic-final-openrouter-never-log",
	OPENCODE_API_KEY: "synthetic-final-opencode-never-log",
} as const;
const INHERITED = {
	MISTRAL_API_KEY: "synthetic-inherited-mistral-never-log",
	OPENROUTER_API_KEY: "synthetic-inherited-openrouter-never-log",
	OPENCODE_API_KEY: "synthetic-inherited-opencode-never-log",
};

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const quote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;

function executable(file: string, content: string) {
	writeFileSync(file, content, { mode: 0o755 });
}

function pinnedCli() {
	const result = spawnSync(REAL_CLI, ["--version"], {
		encoding: "utf8",
		env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: tmpdir() },
	});
	assert.equal(result.error, undefined);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout.trim(), "0.90.0", "the final-exec boundary must exercise the pinned CLI");
}

type Call = {
	argv: string[];
	providers: Record<string, string>;
};

type Fixture = {
	root: string;
	home: string;
	roots: string;
	envFile: string;
	canonical: string;
	alternate: string;
	bin: string;
	callsFile: string;
	cliFile: string;
	env: NodeJS.ProcessEnv;
	calls: () => Call[];
	cliCalls: () => Record<string, string>[];
	artifacts: () => string[];
};

function makeAnalyticsWorkspace(workspace: string) {
	const devcontainer = path.join(workspace, ".devcontainer");
	mkdirSync(devcontainer, { recursive: true });
	writeFileSync(path.join(devcontainer, "devcontainer.json"), `${JSON.stringify({
		name: "Analytics Agent",
		dockerComposeFile: "docker-compose.yml",
		service: "devcontainer",
		workspaceFolder: "/workspace",
		remoteUser: "root",
		userEnvProbe: "none",
	})}\n`);
	writeFileSync(path.join(devcontainer, "docker-compose.yml"), "x-devc-identity:\nservices: {}\n");
	writeFileSync(path.join(devcontainer, "compose-identity.py"), `#!/usr/bin/python3
import hashlib
import os
from pathlib import Path
import sys
if "DEVC_UNKNOWN_SENTINEL" in os.environ or "COMPOSE_ENV_FILES" in os.environ:
    raise SystemExit("caller environment reached the identity helper")

def arg(name):
    return sys.argv[sys.argv.index(name) + 1]

def canonical(value):
    path = Path(value)
    if not path.is_absolute() or path.resolve(strict=True) != path or not path.is_dir():
        raise SystemExit("non-canonical workspace")
    return path

workspace = canonical(arg("--workspace"))
roots = Path(arg("--roots-file"))
if roots.resolve(strict=True) != roots or not roots.is_file():
    raise SystemExit("non-canonical roots")
lines = roots.read_text(encoding="utf-8").splitlines()
marker = "# devc-analytics-canonical: "
markers = [line[len(marker):] for line in lines if line.startswith(marker)]
entries = [line.split("#", 1)[0].rstrip() for line in lines if not line.startswith(marker)]
entries = [entry for entry in entries if entry]
if len(markers) != 1 or entries.count(str(workspace)) != 1 or entries.count(markers[0]) != 1:
    raise SystemExit("ambiguous synthetic analytics identity")
if Path(__file__).resolve().parent.parent != workspace:
    raise SystemExit("helper and workspace differ")
key = hashlib.sha256(str(workspace).encode()).hexdigest()[:32]
if str(workspace) == markers[0]:
    project, volume, mode, port = "analytics-agent_devcontainer", "analytics-postgres", "canonical", "8000"
else:
    project = f"devc-analytics-agent-{key}"
    volume, mode, port = f"analytics-postgres-{key}", "alternate", "0"
print("\\n".join((str(workspace), key, project, volume, mode, port)))
`);
	chmodSync(path.join(devcontainer, "compose-identity.py"), 0o755);
}

function makeStandardWorkspace(workspace: string) {
	const devcontainer = path.join(workspace, ".devcontainer");
	mkdirSync(devcontainer, { recursive: true });
	writeFileSync(path.join(devcontainer, "devcontainer.json"), `${JSON.stringify({
		image: "alpine",
		workspaceFolder: "/workspace",
		remoteUser: "root",
		userEnvProbe: "none",
	})}\n`);
}

function fixture(t: any, options: { finalStatus?: number; marker?: boolean; kind?: "analytics" | "finDoc" | "generic" } = {}): Fixture {
	pinnedCli();
	const root = mkdtempSync(path.join(tmpdir(), "devc-final-exec-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = path.join(root, "home");
	const kind = options.kind ?? "analytics";
	const basename = kind === "analytics" ? "analytics-agent" : kind === "finDoc" ? "finDoc-rag" : "advanced-harness-engineering";
	const canonical = path.join(home, basename);
	const alternate = path.join(home, "alternate", basename);
	if (kind === "analytics") {
		makeAnalyticsWorkspace(canonical);
		makeAnalyticsWorkspace(alternate);
	} else {
		makeStandardWorkspace(canonical);
		makeStandardWorkspace(alternate);
	}
	const configHome = path.join(root, "config");
	const configDir = path.join(configHome, "devc");
	mkdirSync(configDir, { recursive: true });
	const roots = path.join(configDir, "roots");
	writeFileSync(roots, `${kind === "analytics" && options.marker !== false ? `# devc-analytics-canonical: ${canonical}\n` : ""}${canonical}\n${alternate}\n`);
	const envFile = path.join(configDir, "env");
	writeFileSync(envFile, Object.entries(VALUES).map(([key, value]) => `${key}=${value}`).join("\n") + "\n");
	const bin = path.join(root, "bin");
	mkdirSync(bin);
	const callsFile = path.join(root, "docker-calls.jsonl");
	const cliFile = path.join(root, "cli-calls.jsonl");
	const workspaceFile = path.join(root, "mock-workspace");
	const finalStatus = options.finalStatus ?? 0;
	const redactions = [...Object.values(VALUES), ...Object.values(INHERITED)];

	// The wrapper observes the real CLI boundary without recording raw values,
	// then executes the actual pinned CLI. The Docker double emulates only the
	// inspect/ps responses and the CLI's shell-server transport. Final payloads
	// are recorded and never executed on the host.
	executable(path.join(bin, "devcontainer"), `#!/usr/bin/python3
import hashlib
import json
import os
import sys
providers = ${JSON.stringify(PROVIDERS)}
record = {}
for key in providers:
    value = os.environ.get(key)
    record[key] = "unset" if value is None else "sha256:" + hashlib.sha256(value.encode()).hexdigest()
for key in ("COMPOSE_PROJECT_NAME", "DEVC_ANALYTICS_MODE", "DEVC_ANALYTICS_PROJECT", "DEVC_ANALYTICS_VOLUME"):
    record[key] = os.environ.get(key, "unset")
with open(${JSON.stringify(cliFile)}, "a", encoding="utf-8") as stream:
    stream.write(json.dumps(record, sort_keys=True) + "\\n")
os.execv(${JSON.stringify(REAL_CLI)}, [${JSON.stringify(REAL_CLI)}, *sys.argv[1:]])
`);
	executable(path.join(bin, "docker"), `#!/usr/bin/python3
import hashlib
import json
import os
import sys

calls = ${JSON.stringify(callsFile)}
workspace_file = ${JSON.stringify(workspaceFile)}
redactions = ${JSON.stringify(redactions)}
providers = ${JSON.stringify(PROVIDERS)}
args = sys.argv[1:]
record = {"providers": {}}
for key in providers:
    value = os.environ.get(key)
    record["providers"][key] = "unset" if value is None else "sha256:" + hashlib.sha256(value.encode()).hexdigest()
def clean(value):
    for secret in redactions:
        value = value.replace(secret, "<redacted-credential>")
    return value
record["argv"] = [clean(value) for value in args]
def record_call():
    with open(calls, "a", encoding="utf-8") as stream:
        stream.write(json.dumps(record, sort_keys=True) + "\\n")

if not args:
    sys.exit(90)
op = args[0]
if op == "buildx":
    print("29.0.0")
    record_call()
    sys.exit(0)
if op == "-v" or op == "version":
    print("29.0.0")
    record_call()
    sys.exit(0)
if op == "ps":
    for value in args:
        if value.startswith("label=devcontainer.local_folder="):
            with open(workspace_file, "w", encoding="utf-8") as stream:
                stream.write(value.split("=", 1)[1])
    print("container123")
    record_call()
    sys.exit(0)
if op == "inspect":
    try:
        with open(workspace_file, encoding="utf-8") as stream:
            workspace = stream.read()
    except OSError:
        workspace = ${JSON.stringify(canonical)}
    print(json.dumps([{
        "Id": "container123",
        "Name": "/probe",
        "Created": "2026-01-01T00:00:00Z",
        "Config": {
            "User": "root",
            "Env": ["PATH=/usr/bin:/bin", "HOME=/tmp", "SHELL=/bin/sh"],
            "Labels": {"devcontainer.local_folder": workspace},
        },
        "State": {"Running": True, "Status": "running", "StartedAt": "2026-01-01T00:00:00Z"},
        "Mounts": [],
        "NetworkSettings": {"Ports": {}, "Networks": {}},
    }]))
    record_call()
    sys.exit(0)
if op != "exec":
    record_call()
    sys.exit(91)

index = 1
while index < len(args):
    value = args[index]
    if value in ("-i", "-t"):
        index += 1
    elif value in ("-u", "-e", "-w"):
        index += 2
    else:
        break
if index >= len(args):
    sys.exit(92)
command = args[index + 1:]
if command == ["/bin/sh"]:
    record_call()
    os.execvpe(command[0], command, os.environ)
record_call()
sys.exit(${finalStatus})
`);

	const env: NodeJS.ProcessEnv = {
		PATH: `${bin}:${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`,
		HOME: home,
		XDG_CONFIG_HOME: configHome,
		XDG_STATE_HOME: path.join(root, "state"),
		TMPDIR: root,
		NO_COLOR: "1",
		DOCKER_HOST: "tcp://127.0.0.1:1",
		...INHERITED,
		DEVC_UNKNOWN_SENTINEL: "synthetic-unknown-carrier-never-log",
	};
	const lines = (file: string) => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
	return {
		root, home, roots, envFile, canonical, alternate, bin, callsFile, cliFile, env,
		calls: () => lines(callsFile).map((line) => JSON.parse(line) as Call),
		cliCalls: () => lines(cliFile).map((line) => JSON.parse(line) as Record<string, string>),
		artifacts: () => [callsFile, cliFile].filter((file) => existsSync(file)),
	};
}

function runExec(f: Fixture, workspace: string, payload: string[], interactive = false) {
	const args = [DEVC, "__exec", f.roots, f.envFile, workspace, "--", ...payload];
	if (!interactive) {
		return spawnSync("bash", args, { encoding: "utf8", env: f.env, timeout: 20_000 });
	}
	const command = ["bash", ...args].map(quote).join(" ");
	return spawnSync("script", ["-qec", command, "/dev/null"], {
		encoding: "utf8",
		env: f.env,
		timeout: 20_000,
	});
}

function finalCall(f: Fixture): Call {
	const execs = f.calls().filter((call) => call.argv[0] === "exec" && !call.argv.includes("/bin/sh"));
	assert.equal(execs.length, 1, "exactly one final payload exec must reach Docker");
	return execs[0];
}

function assertPayload(call: Call, payload: string[], interactive: boolean) {
	const argv = call.argv;
	const container = argv.indexOf("container123");
	assert.ok(container > 0, argv.join(" "));
	assert.deepEqual(argv.slice(container + 1), payload, "the final Docker payload must be byte-exact");
	assert.equal(argv[1], "-i");
	assert.equal(argv.includes("-t"), interactive, "interactive delivery must preserve the CLI's TTY flag");
	const user = argv.indexOf("-u");
	assert.equal(argv[user + 1], "root");
	const cwd = argv.indexOf("-w");
	assert.equal(argv[cwd + 1], "/workspace");
	assert.ok(argv.includes("COLORTERM=truecolor"));
	for (const name of ["DEVC_EXEC_ROOTS", "DEVC_EXEC_WORKSPACE", "DEVC_EXEC_TRANSPORT", "DEVC_EXEC_MODE"]) {
		assert.ok(!argv.some((arg) => arg.startsWith(`${name}=`)), `${name} leaked into the container argv`);
	}
}

function assertRedacted(f: Fixture, result: { stdout: string; stderr: string }) {
	for (const value of [...Object.values(VALUES), ...Object.values(INHERITED), "synthetic-unknown-carrier-never-log"]) {
		assert.ok(!result.stdout.includes(value) && !result.stderr.includes(value), "a synthetic credential appeared in output");
		for (const artifact of f.artifacts()) {
			assert.ok(!readFileSync(artifact, "utf8").includes(value), `a synthetic credential appeared in ${path.basename(artifact)}`);
		}
	}
	assert.ok(!readdirSync(f.root).some((name) => name.includes("should-not-run")));
}

const payload = (f: Fixture) => [
	"payload-command",
	"",
	"   ",
	"1e4",
	"1.00",
	"0x10",
	"-0",
	"01",
	"1e+4",
	"single' double\"",
	`$(touch ${path.join(f.root, "should-not-run")})`,
	"; * ? $HOME `id`",
	"non-ASCII-π-🔐",
	"--workspace-folder",
	path.join(f.root, "outsider"),
	"--remote-env",
	"OPENROUTER_API_KEY=forged",
	"--",
	"devc-exec-v1-deadbeef",
];

test("real CLI noninteractive final exec delivers approved names only and preserves exact argv", (t) => {
	const f = fixture(t, { finalStatus: 37 });
	const args = payload(f);
	const result = runExec(f, f.canonical, args);
	assert.equal(result.status, 37, result.stdout + result.stderr);
	const call = finalCall(f);
	assertPayload(call, args, false);
	for (const key of ["OPENROUTER_API_KEY", "OPENCODE_API_KEY"] as const) {
		const index = call.argv.indexOf(key);
		assert.ok(index > 0 && call.argv[index - 1] === "-e", `${key} must be a bare Docker exec -e name`);
		assert.equal(call.providers[key], `sha256:${digest(VALUES[key])}`);
		const options = call.argv.slice(0, call.argv.indexOf("container123"));
		assert.ok(!options.some((arg) => arg.startsWith(`${key}=`)), "a credential value entered Docker options");
	}
	assert.equal(call.providers.MISTRAL_API_KEY, "unset");
	const finalArgv = call.argv.join("\0");
	for (const other of f.calls()) {
		if (other.argv.join("\0") === finalArgv) continue;
		for (const key of PROVIDERS) assert.equal(other.providers[key], "unset", `${key} reached a probe/other Docker call`);
	}
	assert.ok(f.cliCalls().length > 0);
	for (const call of f.cliCalls()) {
		for (const key of PROVIDERS) assert.equal(call[key], "unset", `${key} reached the real CLI process`);
	}
	const identity = f.cliCalls().at(-1)!;
	assert.equal(identity.DEVC_ANALYTICS_MODE, "canonical");
	assert.equal(identity.DEVC_ANALYTICS_PROJECT, "analytics-agent_devcontainer");
	assert.equal(identity.DEVC_ANALYTICS_VOLUME, "analytics-postgres");
	assert.equal(identity.COMPOSE_PROJECT_NAME, identity.DEVC_ANALYTICS_PROJECT);
	assertRedacted(f, result);
});

test("final adapter parses approved assignments literally without evaluating them", (t) => {
	const f = fixture(t);
	const literal = `$(touch ${path.join(f.root, "should-not-run")})`;
	writeFileSync(f.envFile, `OPENROUTER_API_KEY='${VALUES.OPENROUTER_API_KEY}'\nOPENCODE_API_KEY=${literal}\nMISTRAL_API_KEY=${VALUES.MISTRAL_API_KEY}\n`);
	const result = runExec(f, f.canonical, ["payload"]);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	const call = finalCall(f);
	assert.equal(call.providers.OPENCODE_API_KEY, `sha256:${digest(literal)}`);
	assert.equal(call.providers.OPENROUTER_API_KEY, `sha256:${digest(VALUES.OPENROUTER_API_KEY)}`);
	assert.equal(call.providers.MISTRAL_API_KEY, "unset");
	assert.equal(existsSync(path.join(f.root, "should-not-run")), false);
	assert.ok(!result.stdout.includes(literal) && !result.stderr.includes(literal));
	for (const artifact of f.artifacts()) assert.ok(!readFileSync(artifact, "utf8").includes(literal));
	assertRedacted(f, result);
});

test("real CLI interactive final exec preserves TTY, status, streams, and exact argv", (t) => {
	const f = fixture(t, { finalStatus: 23 });
	const args = payload(f);
	const result = runExec(f, f.canonical, args, true);
	assert.equal(result.status, 23, result.stdout + result.stderr);
	const call = finalCall(f);
	assertPayload(call, args, true);
	assert.equal(call.providers.OPENROUTER_API_KEY, `sha256:${digest(VALUES.OPENROUTER_API_KEY)}`);
	assert.equal(call.providers.OPENCODE_API_KEY, `sha256:${digest(VALUES.OPENCODE_API_KEY)}`);
	assertRedacted(f, result);
});

test("adapter strips credentials from unmarked calls and rejects forged R3 markers or raw payloads", (t) => {
	const f = fixture(t);
	const adapterEnv = { ...f.env, DEVC_REAL_DOCKER: path.join(f.bin, "docker") };
	const unmarked = spawnSync(ADAPTER, [
		"exec", "-i", "-u", "root",
		"-e", `OPENROUTER_API_KEY=${VALUES.OPENROUTER_API_KEY}`,
		"-e", "COLORTERM=truecolor",
		"container123", "probe",
	], { encoding: "utf8", env: adapterEnv });
	assert.equal(unmarked.status, 0, unmarked.stderr);
	const probe = finalCall(f);
	assert.ok(!probe.argv.some((arg) => arg.startsWith("OPENROUTER_API_KEY=")));
	for (const key of PROVIDERS) assert.equal(probe.providers[key], "unset");

	const markers = [
		["DEVC_EXEC_ROOTS", f.roots],
		["DEVC_EXEC_WORKSPACE", f.canonical],
		["DEVC_EXEC_TRANSPORT", "devc-exec-v1"],
		["DEVC_EXEC_CHECKOUT_KEY", "0".repeat(32)],
		["DEVC_EXEC_PROJECT", "analytics-agent_devcontainer"],
		["DEVC_EXEC_VOLUME", "analytics-postgres"],
		["DEVC_EXEC_MODE", "canonical"],
		["DEVC_EXEC_HOST_PORT", "8000"],
	];
	const markerArgv = markers.flatMap(([name, value]) => ["-e", `${name}=${value}`]);
	rmSync(f.callsFile, { force: true });
	const forged = spawnSync(ADAPTER, [
		"exec", "-i", ...markerArgv, "container123", "devc-exec-v1-7061796c6f6164",
	], { encoding: "utf8", env: adapterEnv });
	assert.notEqual(forged.status, 0, "a forged R3 tuple was accepted");
	assert.equal(f.calls().length, 0, "a forged R3 tuple reached Docker");
	assertRedacted(f, forged);

	const raw = spawnSync(ADAPTER, [
		"exec", "-i", ...markerArgv.slice(0, 6),
		"-e", `DEVC_EXEC_CHECKOUT_KEY=${createHash("sha256").update(f.canonical).digest("hex").slice(0, 32)}`,
		...markerArgv.slice(8),
		"container123", "payload", "1e4",
	], { encoding: "utf8", env: adapterEnv });
	assert.notEqual(raw.status, 0, "an unencoded payload was accepted");
	assert.equal(f.calls().length, 0, "an unencoded payload reached Docker");
	assertRedacted(f, raw);
});

test("exact legacy finDoc root keeps only its approved key without any canonical marker", (t) => {
	const f = fixture(t, { kind: "finDoc" });
	const args = ["payload-command", "1e4", ""];
	const result = runExec(f, f.canonical, args);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	const call = finalCall(f);
	assertPayload(call, args, false);
	assert.equal(call.providers.MISTRAL_API_KEY, `sha256:${digest(VALUES.MISTRAL_API_KEY)}`);
	assert.equal(call.providers.OPENROUTER_API_KEY, "unset");
	assert.equal(call.providers.OPENCODE_API_KEY, "unset");
	assert.ok(call.argv.includes("MISTRAL_API_KEY"));
	assert.ok(!call.argv.includes("OPENROUTER_API_KEY") && !call.argv.includes("OPENCODE_API_KEY"));
	for (const cli of f.cliCalls()) {
		for (const key of PROVIDERS) assert.equal(cli[key], "unset");
	}
	assertRedacted(f, result);
});

test("same-basename finDoc alternate and generic markerless roots remain uncredentialed", (t) => {
	for (const kind of ["finDoc", "generic"] as const) {
		const f = fixture(t, { kind });
		const workspace = kind === "finDoc" ? f.alternate : f.canonical;
		const result = runExec(f, workspace, ["payload-command", "0x10"]);
		assert.equal(result.status, 0, `${kind}: ${result.stdout}${result.stderr}`);
		const call = finalCall(f);
		assertPayload(call, ["payload-command", "0x10"], false);
		for (const key of PROVIDERS) {
			assert.equal(call.providers[key], "unset", `${kind} leaked ${key}`);
			assert.ok(!call.argv.includes(key));
		}
		assertRedacted(f, result);
	}
});

test("guarded analytics without its R3 canonical marker fails before the CLI", (t) => {
	const f = fixture(t, { marker: false });
	const result = runExec(f, f.canonical, ["payload"]);
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /canonical|identity|marker/u);
	assert.equal(f.cliCalls().length, 0);
	assert.equal(f.calls().length, 0);
	assertRedacted(f, result);
});

test("private exec rejects forged, nonregular, symlinked, and relative trust inputs before the CLI", (t) => {
	const cases: { name: string; mutate: (f: Fixture) => { args: string[]; cwd?: string } }[] = [
		{
			name: "forged roots locator",
			mutate: (f) => {
				const forged = path.join(f.root, "forged-roots");
				writeFileSync(forged, readFileSync(f.roots));
				return { args: [DEVC, "__exec", forged, f.envFile, f.canonical, "--", "payload"] };
			},
		},
		{
			name: "forged environment locator",
			mutate: (f) => {
				const forged = path.join(f.root, "forged-env");
				writeFileSync(forged, readFileSync(f.envFile));
				return { args: [DEVC, "__exec", f.roots, forged, f.canonical, "--", "payload"] };
			},
		},
		{
			name: "relative workspace",
			mutate: (f) => ({ args: [DEVC, "__exec", f.roots, f.envFile, "analytics-agent", "--", "payload"], cwd: f.home }),
		},
		{
			name: "symlink roots",
			mutate: (f) => {
				const alias = path.join(f.root, "roots-link");
				symlinkSync(f.roots, alias);
				return { args: [DEVC, "__exec", alias, f.envFile, f.canonical, "--", "payload"] };
			},
		},
		{
			name: "symlink environment",
			mutate: (f) => {
				const alias = path.join(f.root, "env-link");
				symlinkSync(f.envFile, alias);
				return { args: [DEVC, "__exec", f.roots, alias, f.canonical, "--", "payload"] };
			},
		},
		{
			name: "symlink workspace argument",
			mutate: (f) => {
				const alias = path.join(f.root, "workspace-link");
				symlinkSync(f.canonical, alias, "dir");
				return { args: [DEVC, "__exec", f.roots, f.envFile, alias, "--", "payload"] };
			},
		},
		{
			name: "symlink roots entry",
			mutate: (f) => {
				const alias = path.join(f.root, "entry-link");
				symlinkSync(f.canonical, alias, "dir");
				writeFileSync(f.roots, `# devc-analytics-canonical: ${f.canonical}\n${alias}\n${f.alternate}\n`);
				return { args: [DEVC, "__exec", f.roots, f.envFile, alias, "--", "payload"] };
			},
		},
		{
			name: "nonregular environment",
			mutate: (f) => ({ args: [DEVC, "__exec", f.roots, f.root, f.canonical, "--", "payload"] }),
		},
	];
	for (const item of cases) {
		const f = fixture(t);
		const { args, cwd } = item.mutate(f);
		const result = spawnSync("bash", args, { encoding: "utf8", env: f.env, cwd, timeout: 20_000 });
		assert.notEqual(result.status, 0, `${item.name} was accepted`);
		assert.equal(f.cliCalls().length, 0, `${item.name} reached the CLI`);
		assert.equal(f.calls().length, 0, `${item.name} reached Docker`);
		assertRedacted(f, result);
	}
});

test("real CLI alternate analytics resolution stays uncredentialed with the same R3 identity", (t) => {
	const f = fixture(t);
	const result = runExec(f, f.alternate, ["payload-command", "1e4", ""]);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	const call = finalCall(f);
	assertPayload(call, ["payload-command", "1e4", ""], false);
	for (const key of PROVIDERS) {
		assert.equal(call.providers[key], "unset");
		assert.ok(!call.argv.includes(key));
	}
	const cli = f.cliCalls().at(-1)!;
	assert.equal(cli.DEVC_ANALYTICS_MODE, "alternate");
	assert.equal(cli.COMPOSE_PROJECT_NAME, cli.DEVC_ANALYTICS_PROJECT);
	assert.match(cli.DEVC_ANALYTICS_PROJECT, /^devc-analytics-agent-[a-f0-9]{32}$/u);
	assert.match(cli.DEVC_ANALYTICS_VOLUME, /^analytics-postgres-[a-f0-9]{32}$/u);
	assertRedacted(f, result);
});
