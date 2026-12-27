// Validated run lifecycle service.
//
// This module is the only owner of RunRecord.status mutation. Callers express
// intent through small transition methods; the table below is the single
// contract for which transitions are legal. In particular a rejected prompt
// never reaches `resumeInterrupted`, and an interrupted run is wait-complete
// while its worker may still occupy a slot and transcript.

import type { RunRecord, RunStatus } from "./domain/run.ts";
import { holdsChild, isTerminal } from "./domain/run.ts";

const ALLOWED_TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = Object.freeze({
	queued: ["running", "cancelled", "failed"],
	running: ["running", "interrupted", "completed", "failed", "cancelled"],
	interrupted: ["running", "interrupted", "completed", "failed", "cancelled"],
	completed: [],
	failed: [],
	cancelled: [],
});

export function canTransitionRunStatus(from: RunStatus, to: RunStatus): boolean {
	return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}

export interface RunLifecycleService {
	canTransition(from: RunStatus, to: RunStatus): boolean;
	isWaitComplete(run: RunRecord): boolean;
	isSettled(run: RunRecord): boolean;
	transition(run: RunRecord, to: RunStatus): boolean;
	start(run: RunRecord): boolean;
	resumeInterrupted(run: RunRecord): boolean;
	interrupt(run: RunRecord): boolean;
	settle(run: RunRecord, outcome: "completed" | "failed"): boolean;
	fail(run: RunRecord): boolean;
	cancel(run: RunRecord): boolean;
}

export function createRunLifecycleService(): RunLifecycleService {
	const tryTransition = (run: RunRecord, to: RunStatus): boolean => {
		if (!canTransitionRunStatus(run.status, to)) return false;
		run.status = to;
		return true;
	};
	const service: RunLifecycleService = {
		canTransition: canTransitionRunStatus,
		isWaitComplete: (run) => isTerminal(run.status),
		isSettled: (run) => isTerminal(run.status) && !holdsChild(run.status),
		transition(run, to) {
			if (!canTransitionRunStatus(run.status, to)) {
				throw new Error(`Invalid run lifecycle transition ${run.status} -> ${to} for ${run.id}`);
			}
			return tryTransition(run, to);
		},
		start: (run) => tryTransition(run, "running"),
		resumeInterrupted(run) {
			if (run.status === "interrupted") return tryTransition(run, "running");
			return false;
		},
		interrupt: (run) => tryTransition(run, "interrupted"),
		settle: (run, outcome) => tryTransition(run, outcome),
		fail: (run) => tryTransition(run, "failed"),
		cancel: (run) => tryTransition(run, "cancelled"),
	};
	return service;
}
