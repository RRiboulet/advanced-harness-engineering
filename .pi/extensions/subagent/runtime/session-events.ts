// Parent pi session lifecycle event registration.
//
// Coordinates session start/shutdown, agent busy/notification flushing and
// deferred takeover delivery across the runtime owners. Each owner keeps its
// own state; this registration module only sequences the callbacks.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { RunLifecycleService } from "../lifecycle.ts";
import type { NotificationOwner } from "../notifications.ts";
import type { RunRecord } from "../domain/run.ts";
import type { RunRegistry } from "../registry.ts";
import type { LaunchScheduler } from "../scheduler.ts";
import type { WaiterOwner } from "../waiters.ts";
import type { WorkerOwner } from "../worker-owner.ts";
import type { ParentSessionCoordinator } from "./session-coordinator.ts";
import type { ParentTakeoverOwner } from "./parent-takeover.ts";
import type { RunCancellation } from "./run-cancellation.ts";
import type { ToolExposureController } from "./management-tool-exposure.ts";

export interface SessionWidgetPort {
	setStatusUi(ctx: ExtensionContext): void;
	refreshStatusWidget(): void;
	shutdown(): void;
}

export interface SessionInspectorPort {
	shutdown(): void;
}

export interface SessionEventOptions {
	pi: ExtensionAPI;
	session: ParentSessionCoordinator;
	toolExposure: ToolExposureController;
	notifications: NotificationOwner;
	waiters: WaiterOwner;
	takeover: ParentTakeoverOwner;
	workerOwner: WorkerOwner;
	lifecycle: RunLifecycleService;
	registry: RunRegistry;
	scheduler: LaunchScheduler;
	widget: SessionWidgetPort;
	inspector: SessionInspectorPort;
	cancellation: RunCancellation;
	captureRunUsage(run: RunRecord): Promise<void>;
	killOnShutdown: boolean;
	persist(): Promise<void>;
}

export function registerParentSessionEvents(options: SessionEventOptions): void {
	const {
		pi,
		session,
		toolExposure,
		notifications,
		waiters,
		takeover,
		workerOwner,
		lifecycle,
		registry,
		scheduler,
		widget,
		inspector,
		cancellation,
		persist,
	} = options;

	pi.on("before_agent_start", (_event, ctx) => {
		session.setContext(ctx);
		toolExposure.registerManagementTools();
	});

	pi.on("agent_start", () => {
		notifications.setAgentBusy(true);
	});

	pi.on("agent_end", async () => {
		notifications.setAgentBusy(false);
		await notifications.flushPendingNotifications();
	});

	pi.on("agent_settled", (event) => {
		if ((event as { aborted?: boolean }).aborted === true) {
			takeover.failPendingDeliveries(
				"Parent takeover was not delivered because the active parent run was aborted before a distinct scoped run could start.",
			);
			return;
		}
		takeover.flushPendingDeliveries();
	});

	pi.on("session_switch", () => {
		notifications.setAgentBusy(false);
		notifications.clearPendingNotifications();
		takeover.failPendingDeliveries(
			"Parent takeover was not delivered because the parent session switched before a distinct scoped run could start.",
		);
	});

	pi.on("session_start", async (_event, ctx) => {
		notifications.clearOperationalWarnings();
		toolExposure.registerManagementTools();
		await session.ensureSessionPaths(ctx);
		// Remember where the widget would live, but do not install it yet: pi
		// re-arms this extension on reload, and an idle session must not leave an
		// empty strip above the editor. The first live run installs it.
		if (ctx.mode === "tui") widget.setStatusUi(ctx);
		widget.refreshStatusWidget();
	});

	pi.on("session_shutdown", async () => {
		session.beginShutdown();
		notifications.setAgentBusy(false);
		notifications.clearPendingNotifications();
		takeover.failPendingDeliveries(
			"Parent takeover was not delivered because the parent session shut down before a distinct scoped run could start.",
		);
		// First, before any kill-on-shutdown flip: every pending wait is ending,
		// and none of them settled, whatever the run status becomes below.
		waiters.endAllWaiters();
		// The widget and its ticker are parent-session furniture: both must go when
		// the session does, or the ticker keeps the event loop alive (local patch 10).
		widget.shutdown();
		inspector.shutdown();
		session.clearCurrentSessionRuns();
		// Per-session scratch: a reload builds a fresh closure, so this is belt and
		// braces, but it keeps the one piece of in-flight resume state from outliving
		// the session if the closure is ever reused.
		workerOwner.clearTranscriptClaims();
		// Wait for any in-flight queue drain / launchRun to observe `shuttingDown`
		// and release its launching entries before we cancel remaining queued runs
		// and persist final state.
		await scheduler.waitForDrains();
		for (const run of registry.values()) {
			if (run.status === "queued" || scheduler.isLaunching(run.id)) {
				await cancellation.cancelBeforeLaunch(run);
			} else if (options.killOnShutdown && workerOwner.holdsWorker(run)) {
				lifecycle.cancel(run);
				run.finishedAt = Date.now();
				await options.captureRunUsage(run);
				notifications.publishRunSettled(run);
				waiters.notifyRunWaiters(run);
			}
		}
		for (const [id, handle] of [...workerOwner.handleEntries()]) {
			workerOwner.detach(id);
			const run = registry.get(id);
			if (run && workerOwner.holdsWorker(run)) {
				run.rpcTerminatedOnShutdown = true;
			}
			await handle.cancel().catch(() => undefined);
		}
		await persist();
	});
}
