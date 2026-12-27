// Compatibility re-export for the subagent tool runtime contract.
// The contract lives in domain/ so runtime operations and adapters can both
// depend on it without an adapter -> runtime inversion.

export type {
	SubagentCancelOutcome,
	SubagentCleanOutcome,
	SubagentCleanParams,
	SubagentHandoffMode,
	SubagentInterruptOutcome,
	SubagentLaunchOutcome,
	SubagentLaunchParams,
	SubagentPlanStepParams,
	SubagentResumeOutcome,
	SubagentResumeParams,
	SubagentStatusInspectOutcome,
	SubagentStatusListOutcome,
	SubagentTaskParams,
	SubagentThinkingLevel,
	SubagentToolRuntime,
	SubagentWaitOutcome,
	SubagentWaitParams,
} from "../domain/parent-tool-runtime.ts";
