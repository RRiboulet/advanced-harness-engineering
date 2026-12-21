#!/usr/bin/env node
// Provision and diagnose the exact real tools required by the offline
// devcontainer identity tests. The installer is for CI; all verification here
// uses synthetic endpoints and never contacts a Docker daemon.

import { spawnSync } from "node:child_process";
import {
	accessSync,
	chmodSync,
	constants,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const PINS_FILE = fileURLToPath(new URL("../.devcontainer/ci-tools.json", import.meta.url));
const VERSION = /^\d+\.\d+\.\d+$/u;

export function readToolPins() {
	let pins;
	try {
		pins = JSON.parse(readFileSync(PINS_FILE, "utf8"));
	} catch (error) {
		throw new Error(`cannot read checked-in tool pins ${PINS_FILE}: ${error.message}`);
	}
	for (const key of ["devcontainerCli", "dockerCompose"]) {
		if (typeof pins?.[key] !== "string" || !VERSION.test(pins[key])) {
			throw new Error(`checked-in tool pin ${key} must be an exact major.minor.patch version`);
		}
	}
	return { devcontainerCli: pins.devcontainerCli, dockerCompose: pins.dockerCompose };
}

function executable(file, label) {
	try {
		if (!statSync(file).isFile()) throw new Error("not a file");
		accessSync(file, constants.X_OK);
	} catch {
		throw new Error(`${label} is missing or unexecutable: ${file}`);
	}
}

function run(command, args, env, label) {
	const result = spawnSync(command, args, { encoding: "utf8", env, timeout: 15_000 });
	if (result.error) throw new Error(`${label} could not execute: ${result.error.message}`);
	if (result.signal) throw new Error(`${label} terminated by ${result.signal}`);
	if (result.status !== 0) {
		const diagnostic = (result.stderr || result.stdout || "").trim();
		throw new Error(`${label} exited ${result.status}${diagnostic ? `: ${diagnostic}` : ""}`);
	}
	return result.stdout;
}

function exactVersion(output, expected, label, pattern) {
	const text = output.trim();
	const match = pattern.exec(text);
	if (!match || match[1] !== expected) {
		throw new Error(`${label} version mismatch or malformed output: expected ${expected}, got ${JSON.stringify(text)}`);
	}
}

/** Fail closed on absent, unexecutable, wrong-version, or malfunctioning tools. */
export function checkPinnedTools(options = {}) {
	const env = options.env ?? process.env;
	const pins = options.pins ?? readToolPins();
	const cli = options.devcontainerPath ?? env.DEVC_TEST_REAL_DEVCONTAINER ?? "/usr/bin/devcontainer";
	const docker = options.dockerPath ?? env.DEVC_TEST_REAL_DOCKER ?? "/usr/bin/docker";
	executable(cli, "Dev Containers CLI");
	executable(docker, "Docker CLI");

	const cliOutput = run(cli, ["--version"], env, "Dev Containers CLI --version");
	exactVersion(cliOutput, pins.devcontainerCli, "Dev Containers CLI", /^(\d+\.\d+\.\d+)$/u);
	const composeOutput = run(docker, ["compose", "version"], env, "Docker Compose version");
	exactVersion(composeOutput, pins.dockerCompose, "Docker Compose", /^Docker Compose version v?(\d+\.\d+\.\d+)$/u);

	// A CI DOCKER_CONFIG must contain the plugin just installed. This prevents a
	// matching system plugin from hiding a failed or partial managed install.
	if (env.DOCKER_CONFIG) {
		const plugin = path.join(env.DOCKER_CONFIG, "cli-plugins", "docker-compose");
		executable(plugin, "managed Docker Compose plugin");
		const pluginOutput = run(plugin, ["version"], env, "managed Docker Compose plugin version");
		exactVersion(pluginOutput, pins.dockerCompose, "managed Docker Compose plugin", /^Docker Compose version v?(\d+\.\d+\.\d+)$/u);
	}
	return pins;
}

/** Parse only offline `compose config --format json` output, never a daemon response. */
export function parseComposeConfig(output) {
	let config;
	try {
		config = JSON.parse(output);
	} catch (error) {
		throw new Error(`malformed Compose config JSON: ${error.message}`);
	}
	for (const key of ["services", "volumes"]) {
		if (!config || typeof config !== "object" || Array.isArray(config) || !config[key] || typeof config[key] !== "object" || Array.isArray(config[key])) {
			throw new Error(`malformed Compose config JSON: ${key} must be an object`);
		}
	}
	return config;
}

function inside(parent, candidate) {
	const relative = path.relative(parent, candidate);
	return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

/** Install into RUNNER_TEMP only; explicit env paths are shared with CI tests. */
export function installPinnedTools(options = {}) {
	const env = options.env ?? process.env;
	const pins = readToolPins();
	const cli = env.DEVC_TEST_REAL_DEVCONTAINER;
	const docker = env.DEVC_TEST_REAL_DOCKER;
	const dockerConfig = env.DOCKER_CONFIG;
	const temporaryRoot = env.DEVC_TOOL_INSTALL_ROOT ?? env.RUNNER_TEMP;
	if (!cli || !docker || !dockerConfig || !temporaryRoot) {
		throw new Error("install requires DEVC_TEST_REAL_DEVCONTAINER, DEVC_TEST_REAL_DOCKER, DOCKER_CONFIG, and RUNNER_TEMP (or DEVC_TOOL_INSTALL_ROOT)");
	}
	const root = path.resolve(temporaryRoot);
	const installRoot = path.resolve(path.dirname(cli), "..");
	const composeRoot = path.resolve(dockerConfig);
	if (path.basename(cli) !== "devcontainer" || path.basename(path.dirname(cli)) !== "bin" || !inside(root, installRoot) || !inside(root, composeRoot)) {
		throw new Error("refusing to install tools outside the designated temporary root");
	}
	const architecture = { x64: "x86_64", arm64: "aarch64" }[process.arch];
	if (!architecture) throw new Error(`no pinned Compose Linux asset is configured for ${process.arch}`);

	mkdirSync(path.dirname(cli), { recursive: true });
	run(
		"npm",
		["install", "--global", "--prefix", installRoot, "--no-audit", "--no-fund", `@devcontainers/cli@${pins.devcontainerCli}`],
		env,
		"pinned Dev Containers CLI install",
	);

	const pluginDirectory = path.join(composeRoot, "cli-plugins");
	const plugin = path.join(pluginDirectory, "docker-compose");
	const download = path.join(pluginDirectory, `.docker-compose.${process.pid}.download`);
	mkdirSync(pluginDirectory, { recursive: true });
	const url = `https://github.com/docker/compose/releases/download/v${pins.dockerCompose}/docker-compose-linux-${architecture}`;
	try {
		run("curl", ["--fail", "--location", "--silent", "--show-error", "--output", download, url], env, "pinned Docker Compose download");
		chmodSync(download, 0o755);
		renameSync(download, plugin);
	} finally {
		rmSync(download, { force: true });
	}
	return checkPinnedTools({ env, pins, devcontainerPath: cli, dockerPath: docker });
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
	try {
		const command = process.argv[2];
		if (command === "check") {
			const pins = checkPinnedTools();
			console.log(`Dev Containers CLI ${pins.devcontainerCli}; Docker Compose v${pins.dockerCompose}`);
		} else if (command === "install") {
			const pins = installPinnedTools();
			console.log(`Installed Dev Containers CLI ${pins.devcontainerCli}; Docker Compose v${pins.dockerCompose}`);
		} else {
			throw new Error("usage: node tools/devcontainer-tools.mjs check|install");
		}
	} catch (error) {
		console.error(`devcontainer-tools: ${error.message}`);
		process.exitCode = 1;
	}
}
