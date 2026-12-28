// Composition of the parent runtime operations into the tool adapter contract
// and the six management tool definitions.

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

import { createManagementToolDefinitions } from "../adapters/management-tools.ts";
import type {
	SubagentCleanParams,
	SubagentLaunchParams,
	SubagentResumeParams,
	SubagentToolRuntime,
	SubagentWaitParams,
} from "../domain/parent-tool-runtime.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface ParentToolOperations {
	launch(params: SubagentLaunchParams, ctx: ExtensionContext): Promise<unknown>;
	wait(params: SubagentWaitParams, ctx: ExtensionContext, signal?: AbortSignal): Promise<unknown>;
	inspectStatus(id: string, ctx: ExtensionContext): Promise<unknown>;
	listStatus(ctx: ExtensionContext): Promise<unknown>;
	cancel(id: string, ctx: ExtensionContext): Promise<unknown>;
	interrupt(id: string, ctx: ExtensionContext, signal?: AbortSignal): Promise<unknown>;
	resume(params: SubagentResumeParams, ctx: ExtensionContext): Promise<unknown>;
	clean(params: SubagentCleanParams, ctx: ExtensionContext): Promise<unknown>;
}

export function createParentToolRuntime(operations: ParentToolOperations): {
	runtime: SubagentToolRuntime;
	managementTools: ToolDefinition[];
} {
	const runtime = operations as SubagentToolRuntime;
	return {
		runtime,
		managementTools: createManagementToolDefinitions(runtime),
	};
}
