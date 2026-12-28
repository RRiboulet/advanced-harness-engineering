// Parent command and shortcut adapter registration.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { createSubagentCommandAdapters } from "../adapters/commands.ts";
import type { SubagentCommandRuntime } from "../adapters/command-runtime.ts";

export function registerParentCommands(pi: ExtensionAPI, runtime: SubagentCommandRuntime): void {
	const adapters = createSubagentCommandAdapters(runtime);
	pi.registerCommand(adapters.command.name, adapters.command.definition);
	pi.registerShortcut?.(adapters.shortcut.key, adapters.shortcut.definition);
}
