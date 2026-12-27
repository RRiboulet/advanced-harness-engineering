// Narrow runtime operations used by the command and shortcut adapters.

import type { RunRecord } from "../domain/run.ts";

export interface SubagentCommandRuntime {
	/** Read-only snapshot of runs, for the inspector picker. */
	runs(): readonly RunRecord[];
	/** Open the in-process inspector for one run; UI checks stay in the runtime. */
	openInspector(runId: string): Promise<void>;
	/** Highest-priority run under the existing widget ordering. */
	highestPriorityRun(): RunRecord | undefined;
	isShuttingDown(): boolean;
}
