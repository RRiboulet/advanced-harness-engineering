// Lazy management-tool exposure and parent active-tool snapshots.
//
// Owns the per-runtime-instance registration memo for management tools. The
// memo is deliberately per extension instance: a reload builds a new runtime
// and must register the tools again for the new session.

import type { ExtensionAPI, ToolDefinition, ToolExposure } from "@earendil-works/pi-coding-agent";

import { resolveManagementExposure } from "./helpers.ts";

export interface ToolExposureController {
	registerManagementTools(): void;
	getActiveToolsForWorkerBrief(): readonly string[];
}

export function createToolExposureController(
	pi: ExtensionAPI,
	getManagementToolDefinitions: () => readonly ToolDefinition[],
): ToolExposureController {
	let appliedManagementExposure: ToolExposure | undefined;
	let managementToolsRegistered = false;

	const registerManagementTools = (): void => {
		let exposure: ToolExposure | undefined;
		try {
			exposure = resolveManagementExposure(pi.getActiveTools());
		} catch (error) {
			// Not worth failing a session over: without an answer the tools are simply
			// declared, which is always correct.
			console.error(
				`[subagent] could not resolve tool exposure: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		// The first call registers; after that only a changed answer does.
		if (managementToolsRegistered && appliedManagementExposure === exposure) return;
		managementToolsRegistered = true;
		appliedManagementExposure = exposure;
		for (const tool of getManagementToolDefinitions()) {
			pi.registerTool(exposure ? { ...tool, exposure } : tool);
		}
	};

	const getActiveToolsForWorkerBrief = (): readonly string[] => {
		try {
			return pi.getActiveTools();
		} catch (error) {
			// An unbound host must still be able to launch. An empty snapshot is a
			// conservative brief input, not a grant or a reason to lose the run.
			console.error(
				`[subagent] could not snapshot tools for worker brief: ${error instanceof Error ? error.message : String(error)}`,
			);
			return [];
		}
	};

	return { registerManagementTools, getActiveToolsForWorkerBrief };
}
