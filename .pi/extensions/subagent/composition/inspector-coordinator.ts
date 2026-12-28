// Live inspector and worker-UI prompt coordination for one parent runtime.
//
// Owns the active/suspended inspector handles, pending worker UI prompt lock
// and release map. Opens the in-process inspector over injected run/stream
// operations and coordinates parent UI prompts from RPC workers without
// changing run lifecycles.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { RunRecord } from "../domain/run.ts";
import { openSubagentInspector, type InspectorScrollState } from "../inspector.ts";
import type { RpcWorkerUiHooks } from "../rpc-supervisor.ts";

export interface InspectorCoordinatorOptions {
	getRun(id: string): RunRecord | undefined;
	getUiContext(): ExtensionContext | undefined;
	isShuttingDown(): boolean;
	subscribeStream(runId: string, listener: (event: import("../contracts/rpc.ts").RpcStreamEvent) => void): () => void;
	listRunIds(): string[];
	steer(runId: string, message: string): Promise<boolean>;
	abort(runId: string): Promise<boolean>;
	uiHooks?: RpcWorkerUiHooks;
}

export interface InspectorCoordinator {
	openInspector(runId: string, initialScroll?: InspectorScrollState): Promise<void>;
	uiHooks: RpcWorkerUiHooks;
	shutdown(): void;
}

export function createInspectorCoordinator(options: InspectorCoordinatorOptions): InspectorCoordinator {
	let activeInspector: {
		runId: string;
		close: () => void;
		getScrollState: () => InspectorScrollState;
		getRunId?: () => string;
	} | null = null;
	let suspendedInspector: { runId: string; scroll: InspectorScrollState } | null = null;
	let pendingWorkerUiPrompts = 0;
	let uiPromptLock: Promise<void> = Promise.resolve();
	const uiPromptReleases = new Map<string, () => void>();

	const openInspectorForRun = async (
		runId: string,
		initialScroll?: InspectorScrollState,
	): Promise<void> => {
		const uiCtx = options.getUiContext();
		if (!uiCtx || uiCtx.mode !== "tui" || !uiCtx.hasUI || options.isShuttingDown()) return;
		const run = options.getRun(runId);
		if (!run) {
			uiCtx.ui.notify(`Subagent ${runId.slice(0, 8)} not found.`, "warning");
			return;
		}
		if (pendingWorkerUiPrompts > 0) {
			suspendedInspector = {
				runId,
				scroll: initialScroll ?? { scrollOffset: 0, autoFollow: true },
			};
			return;
		}
		if (activeInspector) {
			activeInspector.close();
			activeInspector = null;
		}
		await openSubagentInspector({
			ctx: uiCtx,
			getRun: (id) => options.getRun(id),
			runId,
			listRunIds: () => options.listRunIds(),
			subscribeStream: options.subscribeStream,
			onSteer: options.steer,
			onAbort: options.abort,
			initialScroll,
			onMount: (controls) => {
				activeInspector = { runId, ...controls };
			},
			onClose: () => {
				if (activeInspector?.runId === runId) {
					activeInspector = null;
				}
			},
		});
	};

	const uiHooks: RpcWorkerUiHooks = {
		onWorkerUiPromptStart: async (info) => {
			const prev = uiPromptLock;
			let release!: () => void;
			uiPromptLock = new Promise<void>((resolve) => {
				release = resolve;
			});
			await prev;
			uiPromptReleases.set(`${info.runId}:${info.requestId}`, release);
			pendingWorkerUiPrompts += 1;
			if (activeInspector) {
				suspendedInspector = {
					runId: activeInspector.getRunId?.() ?? activeInspector.runId,
					scroll: activeInspector.getScrollState(),
				};
				const toClose = activeInspector;
				activeInspector = null;
				toClose.close();
			}
			await options.uiHooks?.onWorkerUiPromptStart?.(info);
		},
		onWorkerUiPromptEnd: async (info) => {
			pendingWorkerUiPrompts = Math.max(0, pendingWorkerUiPrompts - 1);
			try {
				await options.uiHooks?.onWorkerUiPromptEnd?.(info);
				if (pendingWorkerUiPrompts === 0 && suspendedInspector && !options.isShuttingDown()) {
					const restore = suspendedInspector;
					suspendedInspector = null;
					void openInspectorForRun(restore.runId, restore.scroll);
				}
			} finally {
				const key = `${info.runId}:${info.requestId}`;
				const release = uiPromptReleases.get(key);
				if (release) {
					uiPromptReleases.delete(key);
					release();
				}
			}
		},
	};

	const shutdown = (): void => {
		if (activeInspector) {
			activeInspector.close();
			activeInspector = null;
		}
		suspendedInspector = null;
	};

	return { openInspector: openInspectorForRun, uiHooks, shutdown };
}
