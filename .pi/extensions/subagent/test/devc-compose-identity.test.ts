import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const REPO_ROOT = path.resolve(new URL("../../../..", import.meta.url).pathname);
const DEVC = path.join(REPO_ROOT, "bin/devc");
const FIELDS = {
	workspace: "DEVC_ANALYTICS_WORKSPACE",
	checkout_key: "DEVC_ANALYTICS_CHECKOUT_KEY",
	project: "DEVC_ANALYTICS_PROJECT",
	volume: "DEVC_ANALYTICS_VOLUME",
	mode: "DEVC_ANALYTICS_MODE",
	host_port: "DEVC_ANALYTICS_HOST_PORT",
} as const;
const SENTINEL = "synthetic-credential-must-not-cross";

type Identity = { [Key in keyof typeof FIELDS]: string };

function key(workspace: string): string {
	return createHash("sha256").update(workspace).digest("hex").slice(0, 32);
}

function expected(workspace: string, canonical: string): Identity {
	const checkoutKey = key(workspace);
	if (workspace === canonical) {
		return {
			workspace,
			checkout_key: checkoutKey,
			project: "analytics-agent_devcontainer",
			volume: "analytics-postgres",
			mode: "canonical",
			host_port: "8000",
		};
	}
	const base = workspace
		.toLowerCase()
		.split("/")
		.pop()!
		.replace(/[^a-z0-9_-]/gu, "_")
		.slice(0, 16)
		.replace(/^[_-]+|[_-]+$/gu, "") || "analytics";
	return {
		workspace,
		checkout_key: checkoutKey,
		project: `devc-${base}-${checkoutKey}`,
		volume: `analytics-postgres-${checkoutKey}`,
		mode: "alternate",
		host_port: "0",
	};
}

function executable(file: string, content: string): void {
	writeFileSync(file, content, { mode: 0o755 });
}

// AHE's unit seam supplies a synthetic helper so this repository's full gate
// needs no sibling checkout. Analytics' suite exercises the real helper and
// real Compose cross-launch contract separately.
function makeWorkspace(workspace: string): void {
	const target = path.join(workspace, ".devcontainer");
	mkdirSync(target, { recursive: true });
	writeFileSync(
		path.join(target, "devcontainer.json"),
		JSON.stringify({ dockerComposeFile: "docker-compose.yml" }),
	);
	writeFileSync(path.join(target, "docker-compose.yml"), "x-devc-identity:\n");
	writeFileSync(path.join(target, "Dockerfile"), "FROM scratch\n");
	writeFileSync(
		path.join(target, "compose-identity.py"),
		`#!/usr/bin/env python3
import hashlib, os, re, sys
if "COMPOSE_ENV_FILES" in os.environ or "DEVC_TEST_CREDENTIAL" in os.environ:
    sys.exit("caller environment reached the identity helper")
roots = sys.argv[sys.argv.index("--roots-file") + 1]
workspace = sys.argv[sys.argv.index("--workspace") + 1]
lines = open(roots, encoding="utf-8").read().splitlines()
markers = [line.split(": ", 1)[1] for line in lines if line.startswith("# devc-analytics-canonical: ")]
if len(markers) != 1:
    sys.exit("roots file must contain exactly one analytics canonical marker")
entries = [line for line in lines if line and not line.startswith("#")]
if entries.count(workspace) != 1 or entries.count(markers[0]) != 1:
    sys.exit("workspace and canonical path must be exact configured roots")
key = hashlib.sha256(workspace.encode()).hexdigest()[:32]
if workspace == markers[0]:
    project, volume, mode, port = "analytics-agent_devcontainer", "analytics-postgres", "canonical", "8000"
else:
    base = re.sub(r"[^a-z0-9_-]", "_", workspace.rsplit("/", 1)[-1].lower())[:16].strip("_-") or "analytics"
    project, volume, mode, port = f"devc-{base}-{key}", f"analytics-postgres-{key}", "alternate", "0"
print("\\n".join((workspace, key, project, volume, mode, port)))
`,
	);
}

test("devc selects one validated path-bound analytics tuple and no credentials", (t) => {
	const temporary = path.join(tmpdir(), `devc25-ahe-${process.pid}-${Date.now()}`);
	t.after(() => rmSync(temporary, { recursive: true, force: true }));
	const canonical = path.join(temporary, "canonical/analytics-agent");
	const alternates = [
		path.join(temporary, "a/analytics-agent"),
		path.join(temporary, "b/analytics-agent"),
	];
	const workspaces = [canonical, ...alternates];
	for (const workspace of workspaces) makeWorkspace(workspace);
	const configHome = path.join(temporary, "config");
	const configDir = path.join(configHome, "devc");
	mkdirSync(configDir, { recursive: true });
	writeFileSync(
		path.join(configDir, "roots"),
		`# devc-analytics-canonical: ${canonical}\n${workspaces.join("\n")}\n`,
	);
	const fakeBin = path.join(temporary, "bin");
	mkdirSync(fakeBin);
	executable(path.join(fakeBin, "docker"), "#!/bin/sh\n[ \"${1:-}\" = info ] && exit 0\nexit 97\n");
	const stateHome = path.join(temporary, "state");
	const home = path.join(temporary, "home");
	mkdirSync(home);

	for (const workspace of workspaces) {
		const capture = path.join(temporary, `capture-${key(workspace)}.json`);
		executable(
			path.join(fakeBin, "devcontainer"),
			`#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nif (process.argv[2] !== "up") process.exit(91);\nwriteFileSync(${JSON.stringify(capture)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env }));\n`,
		);
		const result = spawnSync(DEVC, ["rebuild", workspace], {
			encoding: "utf8",
			env: {
				PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
				HOME: home,
				XDG_CONFIG_HOME: configHome,
				XDG_STATE_HOME: stateHome,
				DOCKER_HOST: "tcp://127.0.0.1:1",
				OPENROUTER_API_KEY: SENTINEL,
				OPENCODE_API_KEY: SENTINEL,
				DEVC_ANALYTICS_MODE: "canonical",
				DEVC_ANALYTICS_VOLUME: "analytics-postgres",
				COMPOSE_ENV_FILES: "synthetic-environment-file-must-not-be-read",
				DEVC_TEST_CREDENTIAL: SENTINEL,
			},
		});
		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.doesNotMatch(result.stdout + result.stderr, new RegExp(SENTINEL, "u"));
		const recorded = JSON.parse(readFileSync(capture, "utf8")) as {
			argv: string[];
			env: Record<string, string>;
		};
		const identity = expected(workspace, canonical);
		for (const [field, environment] of Object.entries(FIELDS)) {
			assert.equal(
				recorded.env[environment],
				identity[field as keyof Identity],
				`${workspace} ${field}`,
			);
		}
		assert.equal(recorded.env.COMPOSE_PROJECT_NAME, identity.project);
		assert.equal(recorded.env.COMPOSE_DISABLE_ENV_FILE, "1");
		assert.equal(recorded.env.COMPOSE_ENV_FILES, undefined);
		assert.equal(recorded.env.OPENROUTER_API_KEY, undefined);
		assert.equal(recorded.env.OPENCODE_API_KEY, undefined);
		assert.equal(recorded.env.DEVC_TEST_CREDENTIAL, undefined);
		assert.deepEqual(recorded.argv.slice(0, 1), ["up"]);
		assert.ok(recorded.argv.includes("--remove-existing-container"));
	}
	const tuples = workspaces.map((workspace) => {
		const identity = expected(workspace, canonical);
		return `${identity.project}\0${identity.volume}`;
	});
	assert.equal(new Set(tuples).size, workspaces.length);
	assert.equal(expected(alternates[0], canonical).host_port, "0");
	assert.equal(expected(alternates[1], canonical).host_port, "0");
});

test("devc fails before the CLI for missing analytics trust inputs", (t) => {
	const temporary = path.join(tmpdir(), `devc25-negative-${process.pid}-${Date.now()}`);
	t.after(() => rmSync(temporary, { recursive: true, force: true }));
	const workspace = path.join(temporary, "analytics-agent");
	makeWorkspace(workspace);
	const configHome = path.join(temporary, "config");
	const configDir = path.join(configHome, "devc");
	mkdirSync(configDir, { recursive: true });
	const roots = path.join(configDir, "roots");
	writeFileSync(roots, `${workspace}\n`);
	const fakeBin = path.join(temporary, "bin");
	mkdirSync(fakeBin);
	executable(path.join(fakeBin, "docker"), "#!/bin/sh\nexit 0\n");
	const capture = path.join(temporary, "called");
	executable(path.join(fakeBin, "devcontainer"), `#!/bin/sh\ntouch ${JSON.stringify(capture)}\n`);
	const environment = {
		PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HOME: temporary,
		XDG_CONFIG_HOME: configHome,
		XDG_STATE_HOME: path.join(temporary, "state"),
	};
	const missingMarker = spawnSync(DEVC, ["rebuild", workspace], {
		encoding: "utf8",
		env: environment,
	});
	assert.notEqual(missingMarker.status, 0, "missing canonical marker must fail closed");
	assert.match(missingMarker.stderr, /exactly one|canonical|identity/u);
	assert.equal(existsSync(capture), false, "the Dev Containers CLI must not be called");

	writeFileSync(roots, `# devc-analytics-canonical: ${workspace}\n${workspace}\n`);
	rmSync(path.join(workspace, ".devcontainer/compose-identity.py"));
	const missingHelper = spawnSync(DEVC, ["rebuild", workspace], {
		encoding: "utf8",
		env: environment,
	});
	assert.notEqual(missingHelper.status, 0, "missing guarded helper must fail closed");
	assert.match(missingHelper.stderr, /helper is missing/u);
	assert.equal(existsSync(capture), false, "the Dev Containers CLI must not be called");
});

test("operator setup keeps R3 mandatory for analytics and narrow markerless compatibility", () => {
	const documentation = readFileSync(path.join(REPO_ROOT, "docs/harness/github-auth.md"), "utf8");
	assert.match(documentation, /# devc-analytics-canonical: \/home\/ubuntu\/analytics-agent/u);
	assert.match(documentation, /exactly one marker/u);
	assert.match(documentation, /fails closed before the CLI/u);
	assert.match(documentation, /exact `\/home\/ubuntu\/finDoc-rag` entry retains its narrow legacy credential compatibility without a marker/u);
	assert.match(documentation, /final Docker exec adapter/u);
	assert.match(documentation, /alternate locators|alternate env path/u);
});

test("the existing AHE production identifier and Compose guards remain wired", () => {
	const source = readFileSync(DEVC, "utf8");
	assert.match(source, /advanced-harness-engineering_devcontainer/u);
	assert.match(source, /compose-identity\.py/u);
	assert.match(source, /\^x-devc-identity:/u);
	assert.match(source, /COMPOSE_DISABLE_ENV_FILE=1/u);
});
