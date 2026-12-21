import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { checkPinnedTools, parseComposeConfig, readToolPins } from "../../../../tools/devcontainer-tools.mjs";

const REPO_ROOT = path.resolve(new URL("../../../..", import.meta.url).pathname);
const read = (...parts: string[]) => readFileSync(path.join(REPO_ROOT, ...parts), "utf8");
const DEV_CONTAINER = ".devcontainer/devcontainer.json";

function jsonc(text: string): any {
	return JSON.parse(text.replace(/^\s*\/\/.*$/gmu, ""));
}

test("the devcontainer has no operational agent environment, credentials, or lifecycle hooks", () => {
	const text = read(DEV_CONTAINER);
	const config = jsonc(text);

	assert.deepEqual(config.containerEnv, { COLORTERM: "truecolor" });
	assert.equal(config.remoteUser, "vscode", "container exec and lifecycle commands run as the mapped workspace user");
	assert.deepEqual(config.runServices, ["test-deps-init"], "the CLI builds and starts the one-shot initializer before the workspace");
	for (const key of [
		"initializeCommand",
		"onCreateCommand",
		"onStartCommand",
		"updateContentCommand",
		"postCreateCommand",
		"postStartCommand",
		"postAttachCommand",
	]) {
		assert.equal(Object.hasOwn(config, key), false, `${key} must not run setup in the general development container`);
	}
	assert.doesNotMatch(text, /PI_CODING_AGENT_DIR|PI_TRUE_COLOR|GH_TOKEN|GH_CONFIG_DIR|localEnv:/u);
	assert.doesNotMatch(config.name, /pi-coding-agent/u);
});

test("agent state stays on the host and a separate mount hides host node_modules symlinks", () => {
	const compose = read(".devcontainer/docker-compose.yml");
	const init = compose.split(/^  test-deps-init:\n/mu)[1]?.split(/^  devcontainer:\n/mu)[0] ?? "";
	const devcontainer = compose.split(/^  devcontainer:\n/mu)[1]?.split(/^volumes:\n/mu)[0] ?? "";

	assert.match(devcontainer, /^\s+- \.\.:\/workspace:cached$/mu, "the source checkout remains available");
	assert.match(devcontainer, /^\s+- test-deps:\/workspace\/node_modules:nocopy$/mu);
	assert.match(devcontainer, /^\s+init: true$/mu, "general process reaping remains enabled");
	assert.match(devcontainer, /^\s+user: vscode$/mu, "the service and direct compose exec default to the workspace user");
	assert.match(devcontainer, /^\s+test-deps-init:\n\s+condition: service_completed_successfully$/mu);
	assert.doesNotMatch(devcontainer, /^\s+entrypoint:/mu, "the long-running service does not need a root entrypoint");
	assert.match(init, /^\s+user: root$/mu, "only the one-shot volume initializer starts as root");
	assert.match(init, /^\s+- test-deps:\/test-deps:nocopy$/mu);
	assert.match(init, /^\s+- \.\.\/package-lock\.json:\/run\/ahe-workspace-owner:ro$/mu, "the initializer derives the mapped host UID without writable workspace access");
	assert.match(init, /^\s+entrypoint: \["\/usr\/local\/bin\/ahe-devcontainer-entrypoint"\]$/mu);
	assert.doesNotMatch(compose, /^\s+name: advanced-harness-engineering-test-deps$/mu, "a fixed name would share dependencies across Compose projects");
	assert.doesNotMatch(compose, /pi-config|\/home\/vscode\/\.pi|GH_CONFIG_DIR|GH_TOKEN|auth\.json|models-store/u);
});

test("Compose resolves distinct dependency volumes and a non-root exec default without a daemon", () => {
	const realCli = process.env.DEVC_TEST_REAL_DEVCONTAINER ?? "/usr/bin/devcontainer";
	const realDocker = process.env.DEVC_TEST_REAL_DOCKER ?? "/usr/bin/docker";
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
		HOME: tmpdir(),
		DOCKER_HOST: "tcp://127.0.0.1:1",
	};
	if (process.env.DOCKER_CONFIG) env.DOCKER_CONFIG = process.env.DOCKER_CONFIG;
	checkPinnedTools({ env, devcontainerPath: realCli, dockerPath: realDocker });

	function resolve(project: string) {
		const result = spawnSync(realDocker, [
			"compose",
			"--env-file",
			"/dev/null",
			"--project-name",
			project,
			"-f",
			path.join(REPO_ROOT, ".devcontainer/docker-compose.yml"),
			"config",
			"--format",
			"json",
		], { encoding: "utf8", env });
		assert.equal(result.error, undefined);
		assert.equal(result.status, 0, result.stderr);
		return parseComposeConfig(result.stdout);
	}

	const canonical = resolve("advanced-harness-engineering_devcontainer");
	const alpha = resolve("ahe-isolation-alpha");
	const beta = resolve("ahe-isolation-beta");
	const repeatedAlpha = resolve("ahe-isolation-alpha");
	assert.equal(canonical.volumes["test-deps"].name, "advanced-harness-engineering_devcontainer_test-deps");
	assert.equal(alpha.volumes["test-deps"].name, "ahe-isolation-alpha_test-deps");
	assert.equal(beta.volumes["test-deps"].name, "ahe-isolation-beta_test-deps");
	assert.equal(repeatedAlpha.volumes["test-deps"].name, alpha.volumes["test-deps"].name, "the persistent volume identity must be stable");
	assert.notEqual(alpha.volumes["test-deps"].name, beta.volumes["test-deps"].name, "distinct checkouts must not replace each other's dependencies");
	assert.notEqual(alpha.volumes["test-deps"].name, canonical.volumes["test-deps"].name);
	assert.notEqual(beta.volumes["test-deps"].name, canonical.volumes["test-deps"].name);
	assert.equal(alpha.services.devcontainer.user, "vscode");
	assert.equal(alpha.services["test-deps-init"].user, "root");
});

test("the resolved-config gate rejects malformed JSON, identity collisions, and valid-alternate refusal", () => {
	const root = mkdtempSync(path.join(tmpdir(), "ahe-compose-negative-"));
	const docker = path.join(root, "docker");
	writeFileSync(docker, `#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = compose ] && [ "$2" = version ]; then
	printf 'Docker Compose version v5.6.1\\n'
	exit 0
fi
project=''
previous=''
for arg in "$@"; do
	if [ "$previous" = --project-name ]; then project="$arg"; fi
	previous="$arg"
done
case " $* " in *" config "*) ;; *) exit 34 ;; esac
fixture="$(basename "$0" | cut -d- -f2)"
if [ "$fixture" = malformed ]; then printf '{'; exit 0; fi
if [ "$fixture" = refusal ] && [ "$project" = ahe-isolation-alpha ]; then
	printf 'synthetic alternate refused\\n' >&2
	exit 42
fi
volume="\${project}_test-deps"
if [ "$fixture" = collision ] && [ "$project" = ahe-isolation-alpha ]; then
	volume=advanced-harness-engineering_devcontainer_test-deps
fi
printf '{"services":{"devcontainer":{"user":"vscode"},"test-deps-init":{"user":"root"}},"volumes":{"test-deps":{"name":"%s"}}}\\n' "$volume"
`);
	chmodSync(docker, 0o755);
	try {
		for (const [fixture, diagnostic] of [
			["malformed", /malformed Compose config JSON/u],
			["collision", /ahe-isolation-alpha_test-deps/u],
			["refusal", /synthetic alternate refused/u],
		] as const) {
			const fixtureDocker = path.join(root, `docker-${fixture}`);
			writeFileSync(fixtureDocker, readFileSync(docker));
			chmodSync(fixtureDocker, 0o755);
			const result = spawnSync(process.execPath, [
				"--test",
				"--test-reporter=tap",
				"--test-name-pattern=^Compose resolves distinct dependency volumes",
				path.join(REPO_ROOT, ".pi/extensions/subagent/test/devcontainer-isolation.test.ts"),
			], {
				encoding: "utf8",
				cwd: REPO_ROOT,
				env: {
					PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
					HOME: root,
					DEVC_TEST_REAL_DEVCONTAINER: process.env.DEVC_TEST_REAL_DEVCONTAINER ?? "/usr/bin/devcontainer",
					DEVC_TEST_REAL_DOCKER: fixtureDocker,
				},
			});
			assert.notEqual(result.status, 0, `${fixture} unexpectedly passed\n${result.stdout}${result.stderr}`);
			assert.match(result.stdout + result.stderr, diagnostic, fixture);
			assert.match(result.stdout, /^# tests 1$/mu, `${fixture} did not select the required test`);
			assert.match(result.stdout, /^# pass 0$/mu);
			assert.match(result.stdout, /^# fail 1$/mu);
			assert.match(result.stdout, /^# skipped 0$/mu);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("real-tool diagnostics reject missing, unexecutable, mismatched, and malfunctioning tools", () => {
	const root = mkdtempSync(path.join(tmpdir(), "ahe-tool-diagnostics-"));
	const cli = path.join(root, "devcontainer");
	const docker = path.join(root, "docker");
	const checker = path.join(REPO_ROOT, "tools/devcontainer-tools.mjs");
	const put = (file: string, body: string, mode = 0o755) => {
		writeFileSync(file, body);
		chmodSync(file, mode);
	};
	const validCli = "#!/usr/bin/env bash\nprintf '0.90.0\\n'\n";
	const validDocker = "#!/usr/bin/env bash\nif [ \"$1\" = compose ] && [ \"$2\" = version ]; then\n\tprintf 'Docker Compose version v5.6.1\\n'\n\texit 0\nfi\nexit 9\n";
	const check = () => spawnSync(process.execPath, [checker, "check"], {
		encoding: "utf8",
		env: {
			PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
			HOME: root,
			DEVC_TEST_REAL_DEVCONTAINER: cli,
			DEVC_TEST_REAL_DOCKER: docker,
		},
	});
	try {
		put(cli, validCli);
		put(docker, validDocker);
		const positive = check();
		assert.equal(positive.status, 0, positive.stderr);
		const expectFailure = (name: string, pattern: RegExp, mutate: () => void) => {
			put(cli, validCli);
			put(docker, validDocker);
			mutate();
			const result = check();
			assert.notEqual(result.status, 0, `${name} unexpectedly passed`);
			assert.match(result.stderr, pattern, name);
		};
		expectFailure("missing CLI", /missing or unexecutable/u, () => rmSync(cli));
		expectFailure("unexecutable CLI", /missing or unexecutable/u, () => chmodSync(cli, 0o644));
		expectFailure("missing Compose", /missing or unexecutable/u, () => rmSync(docker));
		expectFailure("unexecutable Compose", /missing or unexecutable/u, () => chmodSync(docker, 0o644));
		expectFailure("wrong CLI version", /Dev Containers CLI version mismatch/u, () => put(cli, "#!/usr/bin/env bash\nprintf '0.89.0\\n'\n"));
		expectFailure("wrong Compose version", /Docker Compose version mismatch/u, () => put(docker, validDocker.replace("v5.6.1", "v5.6.0")));
		expectFailure("malformed CLI version", /malformed output/u, () => put(cli, "#!/usr/bin/env bash\nprintf 'not-a-version\\n'\n"));
		expectFailure("malformed Compose version", /malformed output/u, () => put(docker, validDocker.replace("v5.6.1", "unknown")));
		expectFailure("failed Compose probe", /exited 23/u, () => put(docker, "#!/usr/bin/env bash\nexit 23\n"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("offline Compose diagnostics reject malformed and incomplete JSON", () => {
	assert.throws(() => parseComposeConfig("{"), /malformed Compose config JSON/u);
	assert.throws(() => parseComposeConfig('{"services":{}}'), /volumes must be an object/u);
	assert.throws(() => parseComposeConfig('{"services":[],"volumes":{}}'), /services must be an object/u);
});

test("CI installer provisions exact pins through synthetic npm and curl endpoints", () => {
	const root = mkdtempSync(path.join(tmpdir(), "ahe-tool-install-"));
	const bin = path.join(root, "fake-bin");
	mkdirSync(bin);
	const npmLog = path.join(root, "npm.log");
	const curlLog = path.join(root, "curl.log");
	const put = (name: string, body: string) => {
		const file = path.join(bin, name);
		writeFileSync(file, body);
		chmodSync(file, 0o755);
	};
	put("npm", `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$NPM_LOG"
prefix=''
package=''
while [ "$#" -gt 0 ]; do
	case "$1" in
		--prefix) prefix="$2"; shift 2 ;;
		@devcontainers/cli@*) package="$1"; shift ;;
		*) shift ;;
	esac
done
[ "$package" = '@devcontainers/cli@0.90.0' ]
mkdir -p "$prefix/bin"
cat > "$prefix/bin/devcontainer" <<'EOF'
#!/usr/bin/env bash
printf '0.90.0\\n'
EOF
chmod 755 "$prefix/bin/devcontainer"
`);
	put("curl", `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$CURL_LOG"
output=''
url=''
while [ "$#" -gt 0 ]; do
	case "$1" in
		--output) output="$2"; shift 2 ;;
		http://*|https://*) url="$1"; shift ;;
		*) shift ;;
	esac
done
case "$url" in
	https://github.com/docker/compose/releases/download/v5.6.1/docker-compose-linux-*) ;;
	*) exit 32 ;;
esac
cat > "$output" <<'EOF'
#!/usr/bin/env bash
printf 'Docker Compose version v5.6.1\\n'
EOF
`);
	put("docker", `#!/usr/bin/env bash
if [ "$1" = compose ] && [ "$2" = version ]; then
	exec "$DOCKER_CONFIG/cli-plugins/docker-compose" version
fi
exit 33
`);
	const env: NodeJS.ProcessEnv = {
		PATH: `${bin}:${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`,
		HOME: root,
		RUNNER_TEMP: root,
		DEVC_TEST_REAL_DEVCONTAINER: path.join(root, "managed", "bin", "devcontainer"),
		DEVC_TEST_REAL_DOCKER: path.join(bin, "docker"),
		DOCKER_CONFIG: path.join(root, "docker-config"),
		NPM_LOG: npmLog,
		CURL_LOG: curlLog,
	};
	try {
		const installer = path.join(REPO_ROOT, "tools/devcontainer-tools.mjs");
		const installed = spawnSync(process.execPath, [installer, "install"], { encoding: "utf8", env });
		assert.equal(installed.status, 0, installed.stderr);
		assert.match(readFileSync(npmLog, "utf8"), /--prefix .*managed .*@devcontainers\/cli@0\.90\.0/u);
		assert.match(readFileSync(curlLog, "utf8"), /v5\.6\.1\/docker-compose-linux-(?:x86_64|aarch64)/u);
		const checked = spawnSync(process.execPath, [installer, "check"], { encoding: "utf8", env });
		assert.equal(checked.status, 0, checked.stderr);
		assert.match(checked.stdout, /Dev Containers CLI 0\.90\.0; Docker Compose v5\.6\.1/u);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("required identity tests retain fail-closed real-tool sections", () => {
	const sections = [
		{
			source: read(".pi/extensions/subagent/test/devc.test.ts"),
			start: 'test("devc: Compose selection isolates same-basename checkouts and preserves production identities"',
			end: 'test("devc: a stopped stale container',
			identities: ["advanced-harness-engineering_devcontainer", "analytics-agent_devcontainer", "analytics-postgres"],
		},
		{
			source: read(".pi/extensions/subagent/test/devcontainer-isolation.test.ts"),
			start: 'test("Compose resolves distinct dependency volumes and a non-root exec default without a daemon"',
			end: 'test("the resolved-config gate rejects',
			identities: ["advanced-harness-engineering_devcontainer_test-deps", "ahe-isolation-alpha_test-deps", "ahe-isolation-beta_test-deps"],
		},
	];
	for (const { source, start, end, identities } of sections) {
		const startIndex = source.indexOf(start);
		const endIndex = source.indexOf(end, startIndex + start.length);
		assert.ok(startIndex >= 0 && endIndex > startIndex, `required test is missing: ${start}`);
		const section = source.slice(startIndex, endIndex);
		assert.doesNotMatch(section, /\bt\.skip\s*\(|\bt\.diagnostic\s*\(/u, "a required real-tool test can skip or merely diagnose");
		assert.match(section, /checkPinnedTools\(/u);
		assert.match(section, /parseComposeConfig\(/u);
		for (const identity of identities) assert.ok(section.includes(identity), `required identity assertion is missing: ${identity}`);
	}
});

test("CI and diagnostics share the exact required real-tool pins", () => {
	assert.deepEqual(readToolPins(), { devcontainerCli: "0.90.0", dockerCompose: "5.6.1" });
	const workflow = read(".github/workflows/checks.yml");
	assert.match(workflow, /node tools\/devcontainer-tools\.mjs install/u);
	assert.match(workflow, /DEVC_TEST_REAL_DEVCONTAINER: \$\{\{ runner\.temp \}\}\/ahe-devcontainer-tools\/bin\/devcontainer/u);
	assert.match(workflow, /DEVC_TEST_REAL_DOCKER: \/usr\/bin\/docker/u);
	assert.match(workflow, /DOCKER_CONFIG: \$\{\{ runner\.temp \}\}\/ahe-devcontainer-docker-config/u);
});

test("only the one-shot test-deps initializer can change the dedicated volume root ownership", () => {
	const entrypoint = read(".devcontainer/entrypoint.sh");
	const dockerfile = read(".devcontainer/Dockerfile");

	assert.match(entrypoint, /chown --no-dereference --reference=\/run\/ahe-workspace-owner "\/test-deps"/u, "volume ownership must match the UID-remapped workspace user, not the initializer image's vscode UID");
	assert.match(entrypoint, /\[ "\$\(id -u\)" -ne 0 \]/u, "the initializer refuses to run as the default workspace user");
	assert.doesNotMatch(entrypoint, /chown\s+(?:-[^\n]*R|--recursive)/u);
	assert.doesNotMatch(entrypoint, /chown[^\n]*(?:\.\.:|\/workspace\s|\/home\/ubuntu)/u);
	assert.doesNotMatch(entrypoint, /setpriv|sudo/u);
	assert.match(dockerfile, /COPY \.devcontainer\/entrypoint\.sh \/usr\/local\/bin\/ahe-devcontainer-entrypoint/u);
});

test("the image preserves general development tools without installing pi or configuring credentials", () => {
	const dockerfile = read(".devcontainer/Dockerfile");

	assert.doesNotMatch(dockerfile, /npm install -g[^\n]*pi-coding-agent|pi --version/u);
	assert.doesNotMatch(dockerfile, /GH_TOKEN|GH_CONFIG_DIR|PI_CODING_AGENT_DIR|PI_TRUE_COLOR|\/home\/vscode\/\.pi/u);
	assert.doesNotMatch(dockerfile, /gh auth setup-git|credential\..*\.helper/u);

	assert.match(dockerfile, /deb\.nodesource\.com\/setup_lts\.x/u, "Node remains available for the tests");
	assert.match(dockerfile, /apt-get install -y tmux git curl jq unzip/u);
	assert.match(dockerfile, /apt-get install -y gh/u, "gh remains as an unauthenticated general-purpose CLI");
	assert.match(dockerfile, /powerlevel10k\.git/u);
	for (const file of ["aliases.zsh", "p10k.zsh", "tmux.conf", "osc52-clipboard"]) {
		assert.match(dockerfile, new RegExp(`COPY \\.devcontainer/shell/${file.replace(".", "\\.")}`, "u"));
	}
});

test("retired agent provisioning files are absent", () => {
	for (const file of [
		".devcontainer/postCreate.sh",
		".devcontainer/ensure-local-pi-stores.sh",
		".devcontainer/pi/settings.json",
	]) {
		assert.equal(existsSync(path.join(REPO_ROOT, file)), false, `${file} must not remain as an operational agent setup path`);
	}
});

test("tmux keeps general truecolor and clipboard support without agent environment", () => {
	const config = read(".devcontainer/shell/tmux.conf");
	assert.match(config, /setenv -g COLORTERM truecolor/u);
	assert.match(config, /set -g set-clipboard on/u);
	assert.doesNotMatch(config, /PI_TRUE_COLOR|PI_CODING_AGENT_DIR|GH_TOKEN/u);
});
