// RPC worker coordinator: composes one worker's process lifetime, JSONL
// transport, stream journal, activity/usage/failure owners, security/UI
// bridges, message handler and settlement. Terminal outcomes are reported
// through callbacks; run status remains owned by the parent lifecycle service.

import * as path from "node:path";

import type { RunFailureMetadata } from "../recovery.ts";

import { WORKER_AUTHORIZATION_PREFIX, WORKER_POLICY_SYNC_PREFIX } from "../../orchestrator/events.ts";
import { createChildActivityTracker } from "./activity-tracker.ts";
import { buildSettledActivitySummary } from "./activity-summary.ts";
import { createFailureState } from "./failure-state.ts";
import { captureGitSnapshot, shouldCaptureGitSnapshot } from "./git-snapshot.ts";
import { createRpcTransport } from "./jsonl-transport.ts";
import { createMessageHandler, type RpcMessageHandler } from "./message-handler.ts";
import type { RpcLiveSnapshot, RpcSupervisorOptions, RpcWorkerHandle } from "./messages.ts";
import { canonicalizePath } from "./paths.ts";
import { DEFAULT_TERMINATE_GRACE_MS, createProcessLifetime, spawnRpcChild } from "./process-lifetime.ts";
import { buildAgentSettlement, createSettlementGate } from "./settlement.ts";
import { createStreamJournal } from "./stream-journal.ts";
import { createRpcUsageTracker } from "./usage-tracker.ts";
import { createUiPromptBridge } from "./ui-prompt-bridge.ts";
import { createWorkerSecurityChannel } from "./worker-security-channel.ts";
import { isRecord } from "./record-values.ts";

const STREAM_FILE_NAME = "stream.jsonl";
const MAX_STDERR_BYTES = 4096;

export function startRpcWorker(options: RpcSupervisorOptions): RpcWorkerHandle {
	const { child, spawnedDetached, processHost } = spawnRpcChild(options);
	const gate = createSettlementGate();
	const lifetime = createProcessLifetime({
		runId: options.runId,
		child,
		spawnedDetached,
		processHost,
		...(options.terminateGraceMs !== undefined ? { terminateGraceMs: options.terminateGraceMs } : {}),
		...(options.onCleanupIncomplete ? { onCleanupIncomplete: options.onCleanupIncomplete } : {}),
		...(options.onCleanupComplete ? { onCleanupComplete: options.onCleanupComplete } : {}),
	});
	let messageHandler: RpcMessageHandler | undefined;
	const transport = createRpcTransport({
		child,
		isAlive: () => lifetime.alive,
		onRecord: (record) => {
			messageHandler?.handleRecord(record);
		},
	});

	const streamPath = path.join(options.runDir, STREAM_FILE_NAME);
	const journal = createStreamJournal({
		streamPath,
		runId: options.runId,
		...(options.onStreamEvent ? { onStreamEvent: options.onStreamEvent } : {}),
	});
	const canonicalCwd = canonicalizePath(options.cwd);
	const activityTracker = createChildActivityTracker(Date.now, canonicalCwd);
	const captureGit = shouldCaptureGitSnapshot(options);
	const preGitSnapshotPromise = captureGit
		? captureGitSnapshot(options.cwd).catch(() => undefined)
		: Promise.resolve(undefined);
	const activityInput = () => ({
		activityTracker,
		captureGit,
		preGitSnapshotPromise,
		cwd: options.cwd,
		canonicalCwd,
		role: options.role ?? options.env?.PI_SUBAGENT_ROLE,
	});

	const failureState = createFailureState();
	let sessionFile: string | undefined;
	let sessionId: string | undefined;
	let stderrTail = "";

	const currentSnapshot = (): RpcLiveSnapshot => {
		const base = messageHandler?.getSnapshotBase() ?? { turns: 0, phase: "starting" as const };
		const latestUsage = usageTracker.getLatestUsage();
		const activitySummary = activityTracker.getSummary();
		return {
			...base,
			...(latestUsage ? { usage: { ...latestUsage } } : {}),
			...(activitySummary ? { activitySummary } : {}),
			...(sessionFile ? { sessionFile } : {}),
			...(sessionId ? { sessionId } : {}),
		};
	};
	const notifySnapshot = (): void => {
		void Promise.resolve(options.onSnapshot?.(currentSnapshot())).catch(() => undefined);
	};
	const usageTracker = createRpcUsageTracker({ notifySnapshot: () => notifySnapshot() });

	const securityChannel = createWorkerSecurityChannel({
		...(options.launchRecord !== undefined ? { launchRecord: options.launchRecord } : {}),
		...(options.authorizeWorker ? { authorizeWorker: options.authorizeWorker } : {}),
		...(options.syncWorkerPolicy ? { syncWorkerPolicy: options.syncWorkerPolicy } : {}),
		...(options.getCtx ? { getCtx: options.getCtx } : {}),
		...(options.isShuttingDown ? { isShuttingDown: options.isShuttingDown } : {}),
		isCancelled: () => gate.cancelled,
		writeStdin: (payload) => transport.write(payload),
		setAuthorizationDenied: (denied) => failureState.setAuthorizationDenied(denied),
		setPolicyRejection: (rejection) => failureState.setPolicyRejection(rejection),
	});
	const uiBridge = createUiPromptBridge({
		runId: options.runId,
		...(options.getCtx ? { getCtx: options.getCtx } : {}),
		...(options.isShuttingDown ? { isShuttingDown: options.isShuttingDown } : {}),
		isCancelled: () => gate.cancelled,
		...(options.uiHooks ? { uiHooks: options.uiHooks } : {}),
		writeStdin: (payload) => transport.write(payload),
	});

	let uiRequestChain: Promise<void> = Promise.resolve();
	const dispatchUiRequest = async (record: Record<string, unknown>): Promise<void> => {
		const method = typeof record.method === "string" ? record.method : "";
		if (!method) return;
		const id = typeof record.id === "string" ? record.id : "";
		const rawTitle = typeof record.title === "string" ? record.title : "";
		if (rawTitle.startsWith(WORKER_AUTHORIZATION_PREFIX)) {
			if (!id) return;
			await securityChannel.handleProtectedWorkerAuthorization(id, method, rawTitle);
			return;
		}
		if (rawTitle.startsWith(WORKER_POLICY_SYNC_PREFIX)) {
			if (!id) return;
			await securityChannel.handleProtectedWorkerPolicySync(id, method, rawTitle);
			return;
		}
		await uiBridge.handle(record);
	};
	const enqueueUiRequest = (record: Record<string, unknown>): void => {
		const method = typeof record.method === "string" ? record.method : "";
		if (
			method === "notify" ||
			method === "setStatus" ||
			method === "setWidget" ||
			method === "setTitle" ||
			method === "set_editor_text"
		) {
			void dispatchUiRequest(record);
			return;
		}
		uiRequestChain = uiRequestChain.then(() => dispatchUiRequest(record)).catch(() => undefined);
	};

	const settleFailedRun = (info: { error: string; failure: RunFailureMetadata }): void => {
		if (!gate.claim()) return;
		messageHandler?.markFailedSettlement();
		lifetime.closeAndTerminate();
		void Promise.all([journal.flush(), buildSettledActivitySummary(activityInput())])
			.then(([, activitySummary]) =>
				options.onSettled?.({
					status: "failed",
					output: "",
					error: info.error,
					failure: info.failure,
					...(usageTracker.getLatestUsage() ? { usage: usageTracker.getLatestUsage() } : {}),
					...(activitySummary ? { activitySummary } : {}),
					...(sessionFile ? { sessionFile } : {}),
				}),
			)
			.catch(() => undefined);
	};
	const startAgentSettlement = (source: {
		aborted: boolean;
		lastAssistant?: Record<string, unknown>;
		lastAgentError?: string;
		maxTurnsExceeded: boolean;
	}): void => {
		void Promise.all([journal.flush(), buildSettledActivitySummary(activityInput())])
			.then(([, activitySummary]) =>
				options.onSettled?.(
					buildAgentSettlement({
						...source,
						...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
						usage: usageTracker.getLatestUsage(),
						activitySummary,
						sessionFile,
						failureMetadata: (overrides) => failureState.snapshot(overrides),
					}),
				),
			)
			.finally(() => {
				lifetime.closeAndTerminate();
			});
	};

	messageHandler = createMessageHandler({
		...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
		...(options.terminateGraceMs !== undefined ? { terminateGraceMs: options.terminateGraceMs } : {}),
		transport,
		journal,
		usageTracker,
		activityTracker,
		failureState,
		notifySnapshot,
		enqueueUiRequest,
		isClosed: () => gate.isClosed(),
		isAlive: () => lifetime.alive,
		flushStreamWrites: () => journal.flush(),
		onInterruptSettled: async (info) => {
			await options.onInterrupted?.(info);
		},
		claimSettlement: () => gate.claim(),
		startAgentSettlement,
		settleFailed: (info) => settleFailedRun(info),
	});

	child.stderr?.on("data", (chunk: Buffer | string) => {
		const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
		stderrTail = (stderrTail + text).slice(-MAX_STDERR_BYTES);
	});

	child.on("exit", () => {
		lifetime.handleExit();
	});

	child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
		lifetime.handleClose();
		transport.rejectPending(new Error(`RPC child exited (code=${code}, signal=${signal})`));
		if (!gate.isClosed()) {
			if (!gate.claim()) return;
			void Promise.all([journal.flush(), buildSettledActivitySummary(activityInput())]).then(
				([, activitySummary]) =>
					options.onUnexpectedExit?.({
						code,
						signal,
						stderrTail: stderrTail.trim(),
						usage: usageTracker.getLatestUsage(),
						activitySummary,
						failure: failureState.snapshot({
							phase: failureState.isPromptAccepted() ? "running" : "startup",
							exitCode: code,
							signal,
							...(!failureState.isPromptAccepted() && !failureState.sawToolExecution()
								? { launchError: true }
								: {}),
						}),
					}),
			);
		}
	});

	child.on("error", (err: Error) => {
		lifetime.handleError();
		transport.rejectPending(err);
		if (!gate.isClosed()) {
			if (!gate.claim()) return;
			void Promise.all([journal.flush(), buildSettledActivitySummary(activityInput())]).then(
				([, activitySummary]) =>
					options.onUnexpectedExit?.({
						code: null,
						signal: null,
						stderrTail: err.message,
						usage: usageTracker.getLatestUsage(),
						activitySummary,
						failure: failureState.snapshot({
							phase: failureState.isPromptAccepted() ? "running" : "startup",
							launchError: true,
							spawnError: true,
							exitCode: null,
							signal: null,
						}),
					}),
			);
		}
	});

	const waitForAbortOutcome = (graceMs: number): Promise<"success" | "rejected" | "unsettled"> => {
		return new Promise((resolve) => {
			let done = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = (outcome: "success" | "rejected" | "unsettled") => {
				if (done) return;
				done = true;
				if (timer) clearTimeout(timer);
				resolve(outcome);
			};
			timer = setTimeout(() => {
				finish(!lifetime.alive || gate.isClosed() ? "rejected" : "unsettled");
			}, graceMs);
			timer.unref?.();
			transport
				.sendCommand({ type: "abort" }, graceMs)
				.then((res) => {
					if (!res || res.success === false || !lifetime.alive) finish("rejected");
					else finish("success");
				})
				.catch(() => {
					finish(!lifetime.alive || gate.isClosed() ? "rejected" : "unsettled");
				});
		});
	};

	// Startup sequence: get_state (to capture sessionFile) while pre-run git snapshot settles, then initial prompt
	void (async () => {
		try {
			const stateRes = await transport.sendCommand({ type: "get_state" });
			if (stateRes.success && isRecord(stateRes.data)) {
				if (typeof stateRes.data.sessionFile === "string" && stateRes.data.sessionFile.trim()) {
					sessionFile = stateRes.data.sessionFile.trim();
				}
				if (typeof stateRes.data.sessionId === "string" && stateRes.data.sessionId.trim()) {
					sessionId = stateRes.data.sessionId.trim();
				}
				if (!lifetime.alive || gate.isClosed()) return;
				await Promise.resolve(options.onState?.({ sessionFile, sessionId }));
			}
		} catch {
			// Best-effort get_state; continue to prompt if still alive
		}
		await preGitSnapshotPromise;
		if (!lifetime.alive || gate.isClosed()) return;
		try {
			const promptRes = await transport.sendCommand({ type: "prompt", message: options.initialPrompt });
			if (promptRes.success && !gate.isClosed()) {
				failureState.setPromptAccepted();
			}
			if (!promptRes.success) {
				if (!gate.isClosed()) {
					if (!gate.claim()) return;
					const activitySummary = await buildSettledActivitySummary(activityInput());
					await Promise.resolve(
						options.onSettled?.({
							status: "failed",
							output: "",
							error: promptRes.error ?? "RPC prompt command rejected.",
							usage: usageTracker.getLatestUsage(),
							...(activitySummary ? { activitySummary } : {}),
							sessionFile,
							failure: failureState.snapshot({
								phase: failureState.isPromptAccepted() ? "running" : "startup",
								launchError: !failureState.isPromptAccepted() && !failureState.sawToolExecution(),
							}),
						}),
					);
					lifetime.closeAndTerminate();
				}
			} else if (isRecord(promptRes.data) && promptRes.data.disposition === "handled") {
				if (!gate.isClosed()) {
					if (!gate.claim()) return;
					const activitySummary = await buildSettledActivitySummary(activityInput());
					await Promise.resolve(
						options.onSettled?.({
							status: "completed",
							output: "",
							usage: usageTracker.getLatestUsage(),
							...(activitySummary ? { activitySummary } : {}),
							sessionFile,
						}),
					);
					lifetime.closeAndTerminate();
				}
			}
		} catch (err) {
			if (!gate.isClosed() && lifetime.alive) {
				if (!gate.claim()) return;
				const activitySummary = await buildSettledActivitySummary(activityInput());
				await Promise.resolve(
					options.onSettled?.({
						status: "failed",
						output: "",
						error: err instanceof Error ? err.message : String(err),
						usage: usageTracker.getLatestUsage(),
						...(activitySummary ? { activitySummary } : {}),
						sessionFile,
						failure: failureState.snapshot({
							phase: failureState.isPromptAccepted() ? "running" : "startup",
							launchError: !failureState.isPromptAccepted() && !failureState.sawToolExecution(),
						}),
					}),
				);
				lifetime.closeAndTerminate();
			}
		}
	})();

	const handler = messageHandler;
	return {
		runId: options.runId,
		get alive() {
			return lifetime.alive;
		},
		steer(message: string) {
			return handler.awaitInterruptSettlement().then(() => transport.sendCommand({ type: "steer", message }));
		},
		followUp(message: string) {
			return handler.awaitInterruptSettlement().then(() => transport.sendCommand({ type: "follow_up", message }));
		},
		async prompt(message: string) {
			await handler.awaitInterruptSettlement();
			handler.resetPromptState();
			return transport.sendCommand({ type: "prompt", message });
		},
		async interrupt() {
			if (!lifetime.alive || gate.isClosed()) return;
			handler.beginInterrupt();
			const graceMs = options.terminateGraceMs ?? DEFAULT_TERMINATE_GRACE_MS;
			try {
				await transport.sendCommand({ type: "clear_queue" }, graceMs).catch(() => undefined);
				if (!lifetime.alive || gate.isClosed()) {
					handler.cancelInterrupt();
					return;
				}
				const outcome = await waitForAbortOutcome(graceMs);
				if (!lifetime.alive || gate.isClosed()) {
					handler.cancelInterrupt();
					return;
				}
				if (outcome === "unsettled") {
					handler.cancelInterrupt();
					settleFailedRun({
						error: "Subagent interrupt did not settle within the terminate grace and was terminated.",
						failure: failureState.snapshot({
							aborted: true,
							stopReason: "aborted",
						}),
					});
					return;
				}
				if (outcome === "rejected") handler.cancelInterrupt();
				// The worker is still alive (success or rejected abort). Do not kill it.
				// Reap every other member of its process group, then SIGKILL survivors after the grace.
				if (spawnedDetached) {
					await lifetime.reapOwnedDescendants();
				}
			} catch (err) {
				handler.cancelInterrupt();
				throw err;
			}
		},
		async cancel() {
			gate.cancel();
			await transport.sendCommand({ type: "abort" }, 1_000).catch(() => undefined);
			lifetime.closeAndTerminate();
		},
		getSnapshot: currentSnapshot,
	};
}
