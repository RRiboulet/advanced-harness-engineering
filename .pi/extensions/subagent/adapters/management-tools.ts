// Composition of the six management tool adapter definitions.

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

import { createCancelTool } from "./cancel-tool.ts";
import { createCleanTool } from "./clean-tool.ts";
import { createInterruptTool } from "./interrupt-tool.ts";
import { createResumeTool } from "./resume-tool.ts";
import { createStatusTool } from "./status-tool.ts";
import type { SubagentToolRuntime } from "./tool-runtime.ts";
import { createWaitTool } from "./wait-tool.ts";

export function createManagementToolDefinitions(runtime: SubagentToolRuntime): ToolDefinition[] {
	return [
		createWaitTool(runtime),
		createStatusTool(runtime),
		createCancelTool(runtime),
		createInterruptTool(runtime),
		createResumeTool(runtime),
		createCleanTool(runtime),
	];
}
