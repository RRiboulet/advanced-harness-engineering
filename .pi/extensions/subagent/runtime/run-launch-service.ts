// Parent run creation, brief/handoff preparation and admission handoff.
//
// Validates and resolves one standalone launch into a queued RunRecord, writes
// its private directories and brief, then registers and announces it through
// the shared start path. Queue admission and worker transport stay in their
// dedicated owners.

import { randomUUID } from "node:crypto";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	reviewChangeKey,
	type ExecutionModeInfo,
	type SkillRegistry,
} from "../../orchestrator/events.ts";
import {
	hasExplicitModelOverride,
	readNonNegativeIntEnv,
	resolveModel,
	validateModelSelection,
} from "../configuration.ts";
import { sanitizeRunText } from "../domain/run-text.ts";
import type { RunRecord } from "../domain/run.ts";
import { resolveWorkerTools, workerModeSelection } from "../domain/worker-launch.ts";
import type { LaunchMode } from "../handoff.ts";
import type { NotificationOwner } from "../notifications.ts";
import type { RunRegistry } from "../registry.ts";
import {
	isSameOrDescendant,
	tmuxSessionName,
	updateAttachCommand,
	validateCwd,
} from "./helpers.ts";
import { resolveMaxTurns } from "../turn-budget.ts";
import { capWorkerToolsForRole } from "../worker-authorization.ts";
import { sanitizeCapabilities, sanitizeRole, sanitizeTools } from "../worker-options.ts";
import { resolveWorkerSkills } from "../worker-skills.ts";
import type { RunPreparer } from "./run-preparation.ts";

export interface SingleRunParams {
	task: string;
	cwd?: string;
	provider?: string;
	model?: string;
	thinking?: string;
	handoff?: LaunchMode;
	role?: string;
	tools?: string[];
	skills?: string[];
	capabilities?: string[];
	maxTurns?: number;
	retries?: number;
	source?: string;
}

export interface RunLaunchServiceOptions {
	ensureSessionPaths(ctx: ExtensionContext): Promise<void>;
	getSessionRunsDir(): string;
	getActiveTools(): readonly string[];
	getThinkingLevel(): string;
	skillRegistry?: SkillRegistry;
	workerRecoveryRetryLimit?: number;
	preparation: RunPreparer;
	registry: RunRegistry;
	notifications: NotificationOwner;
	isShuttingDown(): boolean;
	cancelBeforeLaunch(run: RunRecord): Promise<void>;
	persist(): Promise<void>;
	drainQueue(): Promise<void>;
	refreshStatusWidget(): void;
	addCurrentSessionRun(runId: string): void;
	refreshParentExecutionMode(ctx: ExtensionContext): Promise<ExecutionModeInfo>;
}

export interface RunLaunchService {
	startRun(run: RunRecord): Promise<void>;
	launchSingleRun(ctx: ExtensionContext, params: SingleRunParams): Promise<RunRecord>;
}

export function createRunLaunchService(options: RunLaunchServiceOptions): RunLaunchService {
	const { registry, notifications, persist } = options;

	const startRun = async (run: RunRecord): Promise<void> => {
		if (options.isShuttingDown()) {
			registry.register(run);
			await options.cancelBeforeLaunch(run);
			return;
		}
		registry.register(run);
		options.addCurrentSessionRun(run.id);
		// Announced before the queue admits it: the parent's live set must include a
		// run from the moment the tool returned its id, queued or not.
		notifications.publishRunStarted(run);
		await persist();
		await options.drainQueue();
		// Show the run in the widget now rather than up to 500ms later on the first
		// watcher tick: "I started something" deserves an immediate answer.
		options.refreshStatusWidget();
	};

	const launchSingleRun = async (ctx: ExtensionContext, params: SingleRunParams): Promise<RunRecord> => {
		if (!params.task?.trim()) {
			throw new Error("Subagent task must not be empty. Pass `task` for one run or `tasks` for a fan-out.");
		}
		const cwd = path.resolve(ctx.cwd, params.cwd?.trim() || ".");
		const pinnedReviewChangeKey =
			params.source?.trim() === "review-command" && cwd ? reviewChangeKey(cwd) : "";
		await options.ensureSessionPaths(ctx);
		await validateCwd(cwd);

		const selectedModel = resolveModel(ctx, params.provider, params.model);
		await validateModelSelection(ctx, selectedModel, hasExplicitModelOverride(params.provider, params.model));
		const thinking = params.thinking ?? options.getThinkingLevel();
		const mode = (params.handoff ?? "standalone") as LaunchMode;
		const role = sanitizeRole(params.role);
		const requestedTools = sanitizeTools(params.tools);
		const selectedMode = workerModeSelection(role, await options.refreshParentExecutionMode(ctx));
		const executionMode = selectedMode.mode;
		const executionModeSource = selectedMode.modeSource;
		const skillSelection = resolveWorkerSkills(role, params.skills, cwd, {
			registry: options.skillRegistry,
			mode: executionMode,
		});
		const skills = skillSelection.paths;
		const eligibleSkills = skillSelection.eligibleSkillIds;
		const capabilities = sanitizeCapabilities(params.capabilities);
		const maxTurns = resolveMaxTurns(params.maxTurns, role);
		const retryLimit =
			params.retries !== undefined
				? params.retries
				: options.workerRecoveryRetryLimit ?? readNonNegativeIntEnv("PI_SUBAGENT_RECOVERY_RETRIES", 0);
		if (!Number.isInteger(retryLimit) || retryLimit < 0) {
			throw new Error("Subagent recovery retries must be a non-negative whole number.");
		}
		const id = randomUUID();
		const runDir = path.join(options.getSessionRunsDir(), id);
		const resultPath = path.join(runDir, "result.json");
		const tmuxSession = tmuxSessionName(id);
		const trusted = isSameOrDescendant(path.resolve(ctx.cwd), cwd) && ctx.isProjectTrusted();
		const activeTools = options.getActiveTools();
		const tools = capWorkerToolsForRole(
			resolveWorkerTools(requestedTools, { activeTools, cwd, trusted }),
			role,
		);
		const run: RunRecord = {
			id,
			task: sanitizeRunText(params.task),
			cwd,
			provider: selectedModel.provider,
			model: selectedModel.model,
			thinking,
			tmuxSession,
			tmuxTarget: `${tmuxSession}:0.0`,
			attachCommand: "",
			runDir,
			resultPath,
			trusted,
			status: "queued",
			deliveryState: "unconsumed",
			createdAt: Date.now(),
			mode,
			attempt: 1,
			...(role ? { role } : {}),
			tools,
			...(skills ? { skills } : {}),
			eligibleSkills,
			executionMode,
			executionModeSource,
			...(capabilities ? { capabilities } : {}),
			maxTurns,
			recovery: {
				operationId: id,
				taskId: id,
				attempt: 1,
				retryLimit,
			},
			...(params.source?.trim() ? { source: params.source.trim() } : {}),
			...(pinnedReviewChangeKey ? { reviewChangeKey: pinnedReviewChangeKey } : {}),
		};
		updateAttachCommand(run);

		// Snapshot the handoff now, while the parent's branch is the one the
		// user just asked about, rather than at launch once the run is dequeued.
		// prepareHandoffAndBrief creates the run directories only after the
		// inheritance justification gate succeeds.
		await options.preparation.prepareHandoffAndBrief(run, ctx, activeTools);

		await startRun(run);
		return run;
	};

	return { startRun, launchSingleRun };
}
