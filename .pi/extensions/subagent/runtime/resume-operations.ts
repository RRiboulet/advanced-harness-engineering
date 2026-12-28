// Live steering/follow-up and transcript resume operations.
//
// Owns the in-place re-prompt of an interrupted worker and the resume flow
// that creates a fresh attempt on the same transcript. Transcript claims and
// live worker handles belong to worker-owner; lifecycle status transitions go
// through the lifecycle service.

import { randomUUID } from "node:crypto";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	resolveSubagentWaitRef,
	type AuthorizationContext,
	type Capability,
	type ExecutionModeInfo,
	type SkillRegistry,
} from "../../orchestrator/events.ts";
import type { SubagentResumeOutcome, SubagentResumeParams } from "../domain/parent-tool-runtime.ts";
import { sanitizeRunText } from "../domain/run-text.ts";
import type { RunRecord } from "../domain/run.ts";
import {
	resolveRecordedRunCapabilities,
	resolveRecordedRunTools,
	resolveRecordedWorkerProfile,
	resolveWorkerTools,
} from "../domain/worker-launch.ts";
import { countSessionLines, requireExistingSession } from "../handoff.ts";
import type { RunLifecycleService } from "../lifecycle.ts";
import type { NotificationOwner } from "../notifications.ts";
import type { PlanRegistry } from "./plan-registry.ts";
import type { RunRegistry } from "../registry.ts";
import type { RpcWorkerHandle } from "../rpc-supervisor.ts";
import {
	capWorkerToolsForRole,
	workerDefaultModeSource,
	workerExecutionMode,
} from "../worker-authorization.ts";
import { tmuxSessionName, updateAttachCommand } from "./helpers.ts";
import type { RunPreparer } from "./run-preparation.ts";
import { resolveWorkerSkills } from "../worker-skills.ts";
import type { WorkerOwner } from "../worker-owner.ts";

export interface ResumeOperationOptions {
	ensureSessionPaths(ctx: ExtensionContext): Promise<void>;
	runs: RunRegistry;
	plans: PlanRegistry;
	workerOwner: WorkerOwner;
	lifecycle: RunLifecycleService;
	notifications: NotificationOwner;
	preparation: RunPreparer;
	persist(): Promise<void>;
	refreshStatusWidget(): void;
	getSessionRunsDir(): string;
	getActiveTools(): readonly string[];
	skillRegistry?: SkillRegistry;
	refreshParentExecutionMode(ctx: ExtensionContext): Promise<ExecutionModeInfo>;
	startRun(run: RunRecord): Promise<void>;
}

export interface ResumeOperations {
	steerRun(runId: string, message: string): Promise<boolean>;
	followUpRun(runId: string, message: string): Promise<boolean>;
	resume(params: SubagentResumeParams, ctx: ExtensionContext): Promise<SubagentResumeOutcome>;
}

export function createResumeOperations(options: ResumeOperationOptions): ResumeOperations {
	const { runs, workerOwner, lifecycle, notifications, preparation, persist } = options;

	const promptInterruptedRun = async (
		run: RunRecord,
		handle: RpcWorkerHandle,
		message: string,
	): Promise<void> => {
		const res = await handle.prompt(message);
		if (res && res.success === false) {
			throw new Error(res.error ?? "RPC prompt failed");
		}
		if (!lifecycle.resumeInterrupted(run)) return;
		notifications.resetRunAnnouncement(run.id);
		await persist();
		// The interrupt's settlement removed this run from the parent's live set.
		// Re-publish the snapshot after a successful in-place re-prompt so the
		// parent parks again while the resumed worker is still executing.
		notifications.publishRunsSnapshot();
		options.refreshStatusWidget();
	};

	const steerRun = async (runId: string, message: string): Promise<boolean> => {
		const handle = workerOwner.getHandle(runId);
		if (!handle || !handle.alive) return false;
		const run = runs.get(runId);
		if (run?.status === "interrupted") {
			await promptInterruptedRun(run, handle, message);
		} else {
			await handle.steer(message);
		}
		return true;
	};

	const followUpRun = async (runId: string, message: string): Promise<boolean> => {
		const handle = workerOwner.getHandle(runId);
		if (!handle || !handle.alive) return false;
		const run = runs.get(runId);
		if (run?.status === "interrupted") {
			await promptInterruptedRun(run, handle, message);
		} else {
			await handle.followUp(message);
		}
		return true;
	};

	const resume = async (
		params: SubagentResumeParams,
		ctx: ExtensionContext,
	): Promise<SubagentResumeOutcome> => {
		await options.ensureSessionPaths(ctx);
		const message = params.message.trim();
		if (!message) throw new Error("Resume message must not be empty.");
		const id = resolveSubagentWaitRef(params.id, "run");
		const previous = runs.get(id);
		if (!previous) {
			throw new Error(
				`Unknown subagent run: ${id}` +
					(options.plans.has(id) ? ". That is a plan id: resume an individual step run id instead." : ""),
			);
		}
		if (workerOwner.holdsWorker(previous)) {
			if (params.mode === "follow_up") {
				const sent = await followUpRun(previous.id, message);
				if (!sent) {
					throw new Error(`Subagent ${previous.id} (${previous.status}) does not have an active RPC worker.`);
				}
				return { kind: "live_follow_up", run: previous };
			}
			if (params.mode === "steer") {
				const sent = await steerRun(previous.id, message);
				if (!sent) {
					throw new Error(`Subagent ${previous.id} (${previous.status}) does not have an active RPC worker.`);
				}
				return { kind: "live_steer", run: previous };
			}
			return { kind: "live_refusal", run: previous };
		}

		// The transcript outlives the tmux session, so the conversation is
		// still there. If it is not, fail loudly instead of letting pi
		// silently open an empty session.
		const sessionFile = requireExistingSession(previous.sessionFile, previous.id);

		// A finished run stays terminal forever, so nothing stops two resumes
		// of the same transcript from both passing the guard above. Two pi
		// processes appending to one JSONL produce interleaved branches and
		// scrambled usage baselines, so refuse while one is still in flight.
		const concurrent = workerOwner.findTranscriptUser(sessionFile, previous.id);
		if (concurrent) {
			throw new Error(
				`Run ${concurrent.id} is already using this session file (${concurrent.status}). ` +
					`Wait for it to finish, or resume it instead of ${previous.id}.`,
			);
		}

		// The scan above only sees runs that have ALREADY registered. The work
		// below (mkdir, countSessionLines) awaits before the new run lands, so a
		// second resume fired without awaiting this one would pass the same scan.
		// Claim the transcript synchronously — no await between the check and the
		// add — and release it once the run is registered, where the scan sees it.
		if (!workerOwner.claimTranscript(sessionFile)) {
			throw new Error(
				`Another resume of session file ${sessionFile} is already starting. ` +
					`Wait for it to launch, then resume it instead of ${previous.id}.`,
			);
		}
		try {
			const newId = randomUUID();
			const runDir = path.join(options.getSessionRunsDir(), newId);
			const tmuxSession = tmuxSessionName(newId);
			const parentMode = await options.refreshParentExecutionMode(ctx);
			const executionMode =
				parentMode.modeSource === "explicit"
					? parentMode.mode
					: previous.executionMode ?? workerExecutionMode(previous.role);
			const executionModeSource: AuthorizationContext["modeSource"] =
				parentMode.modeSource === "explicit"
					? "explicit"
					: previous.executionModeSource ??
						workerDefaultModeSource(previous.role, executionMode);
			const resumedSelection = resolveWorkerSkills(previous.role, previous.skills, previous.cwd, {
				registry: options.skillRegistry,
				mode: executionMode,
			});
			const resumedSkills = resumedSelection.paths;
			const activeTools = options.getActiveTools();
			const previousProfile = resolveRecordedWorkerProfile(previous, ctx.sessionManager.getSessionId());
			const previousTools = resolveRecordedRunTools(previous, previousProfile.trustedBrief, activeTools);
			const previousCapabilities = resolveRecordedRunCapabilities(previous, previousProfile.trustedBrief);
			const tools = capWorkerToolsForRole(
				resolveWorkerTools(previousTools, {
					activeTools,
					cwd: previous.cwd,
					trusted: previous.trusted,
				}),
				previous.role,
			);
			const run: RunRecord = {
				...previous,
				tools,
				...(previous.capabilities !== undefined
					? { capabilities: previousCapabilities as Capability[] }
					: {}),
				...(resumedSkills ? { skills: resumedSkills } : { skills: undefined }),
				eligibleSkills: resumedSelection.eligibleSkillIds,
				executionMode,
				executionModeSource,
				id: newId,
				// The follow-up becomes this attempt's task; the original stays on the
				// ancestor record, which `resumeOf` points at. Appending instead
				// would grow the field without bound across attempts.
				task: sanitizeRunText(message),
				tmuxSession,
				tmuxTarget: `${tmuxSession}:0.0`,
				attachCommand: "",
				runDir,
				resultPath: path.join(runDir, "result.json"),
				status: "queued",
				deliveryState: "unconsumed",
				createdAt: Date.now(),
				startedAt: undefined,
				finishedAt: undefined,
				pane: undefined,
				output: undefined,
				// The ancestor's artifact belongs to the ancestor's run dir and
				// describes the ancestor's answer; inheriting it would report a
				// previous attempt's report as this one's from the moment it is
				// queued, and keep it if this attempt is cancelled.
				report: undefined,
				error: undefined,
				usage: undefined,
				activity: undefined,
				activitySummary: undefined,
				// Interrupt history belongs to the run that owns it: a fresh child was
				// never sent an Escape, and inheriting the counters would make
				// subagent_status report an interrupt for an attempt that had none.
				interrupts: undefined,
				interruptedAt: undefined,
				interruptRequestedAt: undefined,
				// A pending question belongs to the attempt that asked it: this attempt
				// gets a fresh channel, so inheriting one would report a blocked run that
				// is not blocked and point subagent_answer at a dead request.
				mode: "resume",
				workerBrief: undefined,
				inheritanceJustification: undefined,
				failure: undefined,
				recovery: undefined,
				resumeOf: previous.id,
				attempt: (previous.attempt ?? 1) + 1,
				planId: undefined,
				stepId: undefined,
				sessionFile,
			};
			updateAttachCommand(run);

			await preparation.ensureRunDirectories(run);
			await preparation.writeBrief(run, ctx, activeTools);
			// Only the child's new turns are charged to this attempt.
			run.usageFromLine = await countSessionLines(sessionFile);

			await options.startRun(run);
			return { kind: "resumed", previous, run, sanitizedMessage: sanitizeRunText(message) };
		} finally {
			// `startRun` has registered the run, so the ordinary scan sees it now;
			// the claim has done its job either way.
			workerOwner.releaseTranscript(sessionFile);
		}
	};

	return { steerRun, followUpRun, resume };
}
