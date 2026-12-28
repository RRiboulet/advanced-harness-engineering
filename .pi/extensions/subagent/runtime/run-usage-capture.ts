// Usage capture for a run from its child transcript.
//
// Honors an injected deterministic capture seam and otherwise reads the child
// session file, excluding inherited lines and remembering a discovered path so
// status and clean can see the transcript before a result reports it.

import type { RunRecord } from "../domain/run.ts";
import { readSessionUsage, reconcileUsageSnapshots } from "../usage.ts";
import { findChildSessionFile } from "./helpers.ts";

export interface RunUsageCaptureOptions {
	/** Deterministic fault-injection seam for usage capture failures. */
	captureRunUsage?: (run: RunRecord) => Promise<void>;
}

export type RunUsageCapture = (run: RunRecord) => Promise<void>;

export function createRunUsageCapture(options: RunUsageCaptureOptions = {}): RunUsageCapture {
	return async (run) => {
		if (options.captureRunUsage) {
			await options.captureRunUsage(run);
			return;
		}
		const sessionFile = await findChildSessionFile(run);
		const transcriptUsage = await readSessionUsage(sessionFile, { fromLine: run.usageFromLine ?? 0 });
		run.usage = reconcileUsageSnapshots(run.usage, transcriptUsage);
		// Remember a discovered path: it makes the child session visible to
		// subagent_status and subagent_clean, which otherwise would not know one
		// exists until the run reported a result.
		if (sessionFile) run.sessionFile = sessionFile;
	};
}
