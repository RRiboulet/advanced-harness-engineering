import assert from "node:assert/strict";
import { constants, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import mcpServersExtension, { buildMcpServers, defaultHasDockerSocket } from "../../mcp-servers.ts";

const EXPECTED_NAMES = ["playwright", "chrome-devtools", "openapi", "docker"] as const;

test("buildMcpServers configures all 4 servers with pinned versions, codemode exposure, and safe defaults", () => {
	const servers = buildMcpServers({
		env: {},
		hasDockerSocket: () => false,
	});

	assert.deepEqual(Object.keys(servers), [...EXPECTED_NAMES]);

	for (const name of EXPECTED_NAMES) {
		const cfg = servers[name];
		assert.equal(cfg.exposure, "codemode", `${name}: exposure`);
		assert.equal(typeof cfg.description, "string", `${name}: description must be a string`);
		assert.ok((cfg.description?.trim().length ?? 0) > 0, `${name}: description must be non-empty`);
	}

	assert.deepEqual(servers.playwright, {
		command: "npx",
		args: ["-y", "@playwright/mcp@0.0.86", "--headless", "--browser", "chromium"],
		enabled: false,
		exposure: "codemode",
		description: servers.playwright.description,
	});

	assert.deepEqual(servers["chrome-devtools"], {
		command: "npx",
		args: ["-y", "chrome-devtools-mcp@1.15.0", "--headless"],
		enabled: false,
		exposure: "codemode",
		description: servers["chrome-devtools"].description,
	});

	assert.deepEqual(servers.openapi, {
		command: "npx",
		args: ["-y", "swagger-mcp@2.0.0"],
		enabled: false,
		exposure: "codemode",
		description: servers.openapi.description,
	});

	assert.deepEqual(servers.docker, {
		command: "npx",
		args: ["-y", "@hypnosis/docker-mcp-server@2.0.1"],
		enabled: false,
		exposure: "codemode",
		description: servers.docker.description,
	});
});

test("buildMcpServers defaults docker to enabled: false even when socket exists or DOCKER_HOST is set", () => {
	const fromSocket = buildMcpServers({
		env: {},
		hasDockerSocket: () => true,
	});
	assert.equal(fromSocket.docker.enabled, false);

	const fromEnv = buildMcpServers({
		env: { DOCKER_HOST: "tcp://localhost:2375" },
		hasDockerSocket: () => false,
	});
	assert.equal(fromEnv.docker.enabled, false);

	const fromWhitespaceEnv = buildMcpServers({
		env: { DOCKER_HOST: "   " },
		hasDockerSocket: () => false,
	});
	assert.equal(fromWhitespaceEnv.docker.enabled, false);
});

test("all 4 server configs satisfy Pi MCP configuration rules", () => {
	const servers = buildMcpServers({
		env: { DOCKER_HOST: "tcp://localhost:2375" },
		hasDockerSocket: () => false,
	});

	const namespaces = new Set<string>();
	for (const [name, cfg] of Object.entries(servers)) {
		assert.match(name, /^[A-Za-z0-9_-]+$/, `${name}: valid server name`);
		const ns = name.replaceAll("-", "_");
		assert.equal(namespaces.has(ns), false, `${name}: unique MCP namespace (${ns})`);
		namespaces.add(ns);

		assert.equal(typeof cfg.enabled, "boolean", `${name}: enabled must be boolean`);
		assert.equal(cfg.exposure, "codemode", `${name}: exposure must be codemode`);
		assert.ok(typeof cfg.description === "string" && cfg.description.trim().length > 0, `${name}: description`);

		if ("command" in cfg) {
			assert.ok(typeof cfg.command === "string" && cfg.command.trim().length > 0, `${name}: non-empty command`);
			assert.ok(Array.isArray(cfg.args) && cfg.args.every((a) => typeof a === "string"), `${name}: string args`);
			assert.equal(
				cfg.args.some((a) => a.includes("@latest")),
				false,
				`${name}: must pin exact package version instead of @latest`,
			);
			if ("type" in cfg && cfg.type !== undefined) {
				assert.equal(cfg.type, "stdio", `${name}: stdio type`);
			}
		} else {
			assert.fail(`${name}: must define command`);
		}
	}
});

test("defaultHasDockerSocket checks socket type and R/W access", async () => {
	const dir = mkdtempSync(join(tmpdir(), "mcp-docker-sock-"));
	try {
		// 1. Missing path -> false
		assert.equal(defaultHasDockerSocket(join(dir, "missing.sock")), false);

		// 2. Non-socket regular file -> false
		const regularFile = join(dir, "regular.file");
		writeFileSync(regularFile, "not-a-socket");
		assert.equal(defaultHasDockerSocket(regularFile), false);

		// 3. Readable/writable unix socket -> true
		const realSock = join(dir, "real.sock");
		const server = createServer();
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(realSock, () => resolve());
		});
		try {
			assert.equal(defaultHasDockerSocket(realSock), true);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	// 4. Socket without R/W permission -> false (deterministic via injected fsOps)
	let checkedMode: number | undefined;
	const deniedResult = defaultHasDockerSocket("/var/run/docker.sock", {
		statSync: () => ({ isSocket: () => true }),
		accessSync: (_path, mode) => {
			checkedMode = mode;
			throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
		},
	});
	assert.equal(deniedResult, false);
	assert.equal(checkedMode, constants.R_OK | constants.W_OK);

	// 5. Injected fsOps: non-socket skips accessSync -> false
	let accessCalled = false;
	const nonSocketResult = defaultHasDockerSocket("/var/run/docker.sock", {
		statSync: () => ({ isSocket: () => false }),
		accessSync: () => {
			accessCalled = true;
		},
	});
	assert.equal(nonSocketResult, false);
	assert.equal(accessCalled, false);
});

test("default export registers all 4 MCP servers matching buildMcpServers()", () => {
	const registered = new Map<string, unknown>();
	const pi = {
		registerMcpServer(name: string, config: unknown) {
			registered.set(name, config);
		},
	};

	mcpServersExtension(pi as never);

	assert.deepEqual(Object.fromEntries(registered), buildMcpServers());
});
