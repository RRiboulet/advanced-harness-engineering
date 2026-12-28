// Run cancellation operations shared by tool cancellation, plan cascade and
// pre-launch shutdown cancellation.
//
// All status changes go through the lifecycle service; this owner also detaches
// the live worker handle, captures usage before persisting and announces the
// cancelled transition. Callers own persistence and waiter fan-out where the
// original sequence required it.

import type { RunRecord } from "../domain/run.ts";
import type { RunLifecycleService } from "../lifecycle.ts";
import type { NotificationOwner } from "../notifications.ts";
import type { WaiterOwner } from "../waiters.ts";
import type { WorkerOwner } from "../worker-owner.ts";

export interface RunCancellationOptions {
	lifecycle: RunLifecycleService;
	workerOwner: WorkerOwner;
	notifications: NotificationOwner;
	waiters: WaiterOwner;
	persist(): Promise<void>;
	captureRunUsage(run: RunRecord): Promise<void>;
}

export interface RunCancellation {
	cancelBeforeLaunch(run: RunRecord): Promise<void>;
	cancelRunRecord(run: RunRecord, reason?: string): Promise<boolean>;
}

export function createRunCancellation(options: RunCancellationOptions): RunCancellation {
	const { lifecycle, workerOwner, notifications, waiters, persist, captureRunUsage } = options;

	const cancelBeforeLaunch = async (run: RunRecord): Promise<void> => {
		if (run.status === "cancelled") return;
		if (!lifecycle.cancel(run)) return;
		run.finishedAt = Date.now();
		run.error ??= "Cancelled: session shut down before launch.";
		notifications.publishRunSettled(run);
		waiters.notifyRunWaiters(run);
		await persist();
	};

	const cancelRunRecord = async (run: RunRecord, reason?: string): Promise<boolean> => {
		if (lifecycle.isSettled(run)) return false;
		run.interruptRequestedAt = undefined;
		const rpcHandle = workerOwner.detach(run.id);
		if (rpcHandle) {
			await rpcHandle.cancel().catch(() => undefined);
		}
		if (!lifecycle.cancel(run)) return false;
		run.finishedAt = Date.now();
		if (reason) run.error ??= reason;
		// A cancelled run is very often one that had already spent real tokens;
		// read them before the terminal status is persisted, not never. The session
		// file survives the tmux kill, so this is still readable.
		await captureRunUsage(run);
		// Cancellation is terminal for a parked parent, not only for status/wait.
		notifications.publishRunSettled(run);
		return true;
	};

	return { cancelBeforeLaunch, cancelRunRecord };
}
