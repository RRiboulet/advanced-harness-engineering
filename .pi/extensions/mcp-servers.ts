import type { ExtensionAPI, McpServerConfig } from "@earendil-works/pi-coding-agent";
import { accessSync, constants, statSync } from "node:fs";

export interface DockerSocketFsOps {
	statSync: (path: string) => { isSocket(): boolean };
	accessSync: (path: string, mode: number) => void;
}

export interface BuildMcpServersOptions {
	env?: NodeJS.ProcessEnv;
	hasDockerSocket?: () => boolean;
}

export function defaultHasDockerSocket(
	socketPath = "/var/run/docker.sock",
	fsOps: DockerSocketFsOps = { statSync, accessSync },
): boolean {
	try {
		if (!fsOps.statSync(socketPath).isSocket()) {
			return false;
		}
		fsOps.accessSync(socketPath, constants.R_OK | constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

export function buildMcpServers(_options: BuildMcpServersOptions = {}): Record<string, McpServerConfig> {
	return {
		playwright: {
			command: "npx",
			args: ["-y", "@playwright/mcp@0.0.86", "--headless", "--browser", "chromium"],
			enabled: false,
			exposure: "codemode",
			description: "Browser automation and web page inspection via Playwright.",
		},
		"chrome-devtools": {
			command: "npx",
			args: ["-y", "chrome-devtools-mcp@1.15.0", "--headless"],
			enabled: false,
			exposure: "codemode",
			description: "Chrome DevTools inspection, console, network, and performance debugging.",
		},
		openapi: {
			command: "npx",
			args: ["-y", "swagger-mcp@2.0.0"],
			enabled: false,
			exposure: "codemode",
			description: "Explore Swagger/OpenAPI contracts, schemas, and test REST endpoints.",
		},
		docker: {
			command: "npx",
			args: ["-y", "@hypnosis/docker-mcp-server@2.0.1"],
			enabled: false,
			exposure: "codemode",
			description: "Inspect and manage Docker containers, Compose stacks, and logs.",
		},
	};
}

export default function mcpServersExtension(pi: ExtensionAPI): void {
	for (const [name, config] of Object.entries(buildMcpServers())) {
		pi.registerMcpServer(name, config);
	}
}
