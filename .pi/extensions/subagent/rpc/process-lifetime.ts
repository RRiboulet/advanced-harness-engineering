// Worker process lifetime owner: spawn, detached process-group ownership,
// termination escalation, cleanup timers and cleanup reports. It does not own
// run state, JSONL framing, activity, or settlement outcomes.

import { spawn } from "node:child_process";

import type {
	CleanupCompleteInfo,
	CleanupIncompleteInfo,
	RpcChildProcess,
	RpcSupervisorOptions,
	SpawnRpcOptions,
} from "./messages.ts";
import {
	createOwnedProcessTracker,
	defaultProcessHost,
	type OwnedProcessTracker,
	type OwnedSignalResult,
	type ProcessHost,
} from "./owned-termination.ts";

export const DEFAULT_TERMINATE_GRACE_MS = 500;

export function defaultSpawnRpc(options: SpawnRpcOptions): RpcChildProcess {
	return spawn(options.command, options.args, {
		cwd: options.cwd,
		env: options.env,
		stdio: ["pipe", "pipe", "pipe"],
		...(process.platform !== "win32" ? { detached: true } : {}),
	});
}

export function spawnRpcChild(options: RpcSupervisorOptions): {
	child: RpcChildProcess;
	spawnedDetached: boolean;
	processHost: ProcessHost;
} {
	const spawnFn = options.spawnRpc ?? defaultSpawnRpc;
	const spawnedDetached =
		process.platform !== "win32" && (options.detachedProcessGroup ?? spawnFn === defaultSpawnRpc);
	const processHost = options.processHost ?? defaultProcessHost;
	let child: RpcChildProcess;
	try {
		child = spawnFn({
			command: options.command,
			args: options.args,
			cwd: options.cwd,
			env: options.env,
		});
	} catch (error) {
		const wrapped = error instanceof Error ? error : new Error(String(error));
		(wrapped as Error & { workerLaunchUnavailable?: boolean }).workerLaunchUnavailable = true;
		throw wrapped;
	}
	return { child, spawnedDetached, processHost };
}

export interface ProcessLifetime {
	readonly alive: boolean;
	closeAndTerminate(): void;
	reapOwnedDescendants(): Promise<void>;
	handleExit(): void;
	handleClose(): void;
	handleError(): void;
	maybeCompleteCleanup(): void;
}

export function createProcessLifetime(input: {
	runId: string;
	child: RpcChildProcess;
	spawnedDetached: boolean;
	processHost: ProcessHost;
	terminateGraceMs?: number;
	onCleanupIncomplete?: (info: CleanupIncompleteInfo) => void;
	onCleanupComplete?: (info: CleanupCompleteInfo) => void;
}): ProcessLifetime {
	const { child, spawnedDetached } = input;
	let ownedProcesses: OwnedProcessTracker | undefined;
	if (spawnedDetached && typeof child.pid === "number" && child.pid > 0) {
		ownedProcesses = createOwnedProcessTracker(child.pid, input.processHost);
	}
	let alive = true;
	let killGraceTimer: NodeJS.Timeout | undefined;
	let terminateInitiated = false;
	let childFinished = false;
	let delayedKillAttempted = false;
	let cleanupCompleteReported = false;
	let cleanupVerificationTimer: NodeJS.Timeout | undefined;
	let cleanupVerificationStartedAt: number | undefined;
	const cleanupIncompleteReasons = new Set<string>();
	const cleanupIncompletePids = new Set<number>();

	const reportCleanupIncomplete = (
		phase: CleanupIncompleteInfo["phase"],
		result: Pick<OwnedSignalResult, "incomplete" | "skipped" | "reasons">,
		signal?: NodeJS.Signals,
	): void => {
		if (!result.incomplete) return;
		const reasons = result.reasons.length > 0 ? result.reasons : ["cleanup ownership could not be established"];
		const pids = result.skipped.map((entry) => entry.pid);
		for (const reason of reasons) cleanupIncompleteReasons.add(reason);
		for (const pid of pids) cleanupIncompletePids.add(pid);
		try {
			input.onCleanupIncomplete?.({
				runId: input.runId,
				phase,
				...(signal ? { signal } : {}),
				reason: reasons.join("; "),
				pids,
			});
		} catch {
			// Diagnostics must never break termination.
		}
	};

	const completeCleanup = (): void => {
		if (cleanupCompleteReported) return;
		cleanupCompleteReported = true;
		if (cleanupVerificationTimer) {
			clearTimeout(cleanupVerificationTimer);
			cleanupVerificationTimer = undefined;
		}
		if (killGraceTimer) {
			clearTimeout(killGraceTimer);
			killGraceTimer = undefined;
		}
		try {
			input.onCleanupComplete?.({
				runId: input.runId,
				incomplete: cleanupIncompleteReasons.size > 0 || cleanupIncompletePids.size > 0,
				reasons: [...cleanupIncompleteReasons],
				pids: [...cleanupIncompletePids].sort((a, b) => a - b),
			});
		} catch {
			// Diagnostics must never break termination.
		}
	};

	const maybeCompleteCleanup = (): void => {
		if (cleanupCompleteReported || !childFinished) return;
		if (!spawnedDetached || !ownedProcesses) {
			completeCleanup();
			return;
		}
		if (!terminateInitiated) return;
		const live = ownedProcesses.listLiveOwnedPids();
		const recordedIncomplete = ownedProcesses.collectIncompleteOwnership();
		if (
			recordedIncomplete.incomplete &&
			(recordedIncomplete.reasons.some((reason) => !cleanupIncompleteReasons.has(reason)) ||
				recordedIncomplete.skipped.some((entry) => !cleanupIncompletePids.has(entry.pid)))
		) {
			reportCleanupIncomplete(
				delayedKillAttempted ? "delayed-kill" : "terminate",
				recordedIncomplete,
			);
		}
		if (live.length === 0) {
			completeCleanup();
			return;
		}
		if (!delayedKillAttempted) {
			armKillGraceTimer();
			return;
		}
		// The delayed SIGKILL was sent. Give the verified processes a brief
		// window to disappear before reporting cleanup complete.
		if (cleanupVerificationStartedAt === undefined) cleanupVerificationStartedAt = Date.now();
		if (Date.now() - cleanupVerificationStartedAt >= 2_000) {
			for (const pid of live) {
				const reason = `process ${pid} is still alive after SIGKILL cleanup`;
				cleanupIncompleteReasons.add(reason);
				cleanupIncompletePids.add(pid);
				try {
					input.onCleanupIncomplete?.({
						runId: input.runId,
						phase: "delayed-kill",
						signal: "SIGKILL",
						reason,
						pids: [pid],
					});
				} catch {
					// Diagnostics must never break termination.
				}
			}
			completeCleanup();
			return;
		}
		if (!cleanupVerificationTimer) {
			cleanupVerificationTimer = setTimeout(() => {
				cleanupVerificationTimer = undefined;
				maybeCompleteCleanup();
			}, 25);
			cleanupVerificationTimer.unref?.();
		}
	};

	const armKillGraceTimer = (): void => {
		if (killGraceTimer) return;
		const graceMs = input.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS;
		killGraceTimer = setTimeout(() => {
			killGraceTimer = undefined;
			if (spawnedDetached) {
				if (ownedProcesses) {
					const result = ownedProcesses.signalOwned("SIGKILL", { includeLeader: true, rescan: true });
					reportCleanupIncomplete("delayed-kill", result, "SIGKILL");
				}
				delayedKillAttempted = true;
				maybeCompleteCleanup();
				return;
			}
			if (!alive) {
				maybeCompleteCleanup();
				return;
			}
			try {
				child.kill("SIGKILL");
			} catch {
				// ignore
			}
		}, graceMs);
		killGraceTimer.unref?.();
	};

	const closeAndTerminate = (): void => {
		try {
			child.stdin?.end();
		} catch {
			// ignore
		}
		if (!alive) return;
		terminateInitiated = true;
		if (spawnedDetached) {
			if (ownedProcesses) {
				ownedProcesses.captureOwnedGroup({ allowAfterLeaderExit: true });
				const result = ownedProcesses.signalOwned("SIGTERM", { includeLeader: true, rescan: true });
				reportCleanupIncomplete("terminate", result, "SIGTERM");
			}
		} else {
			try {
				child.kill("SIGTERM");
			} catch {
				// ignore
			}
		}
		armKillGraceTimer();
	};

	const reapOwnedDescendants = async (): Promise<void> => {
		if (!ownedProcesses) return;
		ownedProcesses.captureOwnedGroup({ allowAfterLeaderExit: false });
		let result = ownedProcesses.signalOwned("SIGTERM", { includeLeader: false, rescan: true });
		reportCleanupIncomplete("reap", result, "SIGTERM");
		const graceMs = input.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS;
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, graceMs);
			timer.unref?.();
		});
		result = ownedProcesses.signalOwned("SIGKILL", { includeLeader: false, rescan: true });
		reportCleanupIncomplete("reap", result, "SIGKILL");
		maybeCompleteCleanup();
	};


	const cleanupDetachedGroupOnExit = (): void => {
		if (!spawnedDetached || terminateInitiated || !ownedProcesses) return;
		terminateInitiated = true;
		const captured = ownedProcesses.captureOwnedGroup({ allowAfterLeaderExit: true });
		const result = ownedProcesses.signalOwned("SIGTERM", { includeLeader: true, rescan: false });
		reportCleanupIncomplete("exit-cleanup", result, "SIGTERM");
		if (captured.length > 0 || result.incomplete) {
			armKillGraceTimer();
		}
	};

	return {
		get alive() {
			return alive;
		},
		closeAndTerminate,
		reapOwnedDescendants,
		handleExit() {
			cleanupDetachedGroupOnExit();
		},
		handleClose() {
			alive = false;
			childFinished = true;
			if (!spawnedDetached) {
				if (killGraceTimer) {
					clearTimeout(killGraceTimer);
					killGraceTimer = undefined;
				}
			} else {
				if (!terminateInitiated) {
					cleanupDetachedGroupOnExit();
				}
				if (killGraceTimer && ownedProcesses && !ownedProcesses.hasLiveOwned()) {
					clearTimeout(killGraceTimer);
					killGraceTimer = undefined;
				}
			}
			maybeCompleteCleanup();
		},
		handleError() {
			alive = false;
			childFinished = true;
			cleanupDetachedGroupOnExit();
			maybeCompleteCleanup();
		},
		maybeCompleteCleanup,
	};
}
