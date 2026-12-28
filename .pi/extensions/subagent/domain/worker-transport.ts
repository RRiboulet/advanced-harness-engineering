// Narrow worker-transport contract injected into scheduling and plan execution.
//
// Queue/concurrency decisions and plan execution coordination call `launch` for
// a run they have already admitted; the concrete launch preparation and RPC
// process transport stay behind this contract.

import type { RunRecord } from "./run.ts";

export interface WorkerTransport {
	/** Launch the worker for an admitted run; resolves when launch submission finishes. */
	launch(run: RunRecord): Promise<void>;
}
