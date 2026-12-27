// Dependency-plan execution coordinator.
//
// Owns the runtime coordination around the pure rules in `plan.ts`: starting
// ready steps, turning run settlements/cancellations/reconciliation into plan
// advances, abandoning queued attempts, publishing plan settlement and offering
// parent takeover when retries are exhausted. All worker launching, run
// lifecycle, persistence, persistence-backed notifications and role checks are
// injected through narrow ports so this module stays independent of concrete
// RPC/process transport and presentation.

import type { RunRecord } from "./domain/run.ts";
import {
	abandonQueuedPlanStep,
	cancelPlanStep,
	cancelPreparedPlanStep,
	failPlanStep,
	markStepLaunched,
	queuedStopCandidates,
	readyStepIds,
	reconcilePlan,
	rejectPendingPlanStep,
	resolvePlan,
	settlePlanStep,
	type PlanAdvance,
	type PlanRecord,
	type PlanStepRun,
	type PlanStepState,
} from "./plan.ts";
import { classifyWorkerFailure, type WorkerFailureClassification } from "./recovery.ts";

export interface PlanRoleCheck {
	allowed: boolean;
	reason?: string;
}

export interface PlanExecutionRunPort {
	get(id: string): RunRecord | undefined;
	values(): Iterable<RunRecord>;
	/** Construct the next attempt run record; no I/O, no launch. */
	build(plan: PlanRecord, step: PlanStepState): RunRecord;
	/** Create run/session directories, brief and handoff before startRun. */
	prepare(run: RunRecord, plan: PlanRecord, step: PlanStepState): Promise<void>;
	/** Register, announce and admit the run through the shared scheduler. */
	start(run: RunRecord): Promise<void>;
	/** True while the shared scheduler holds the admitted-but-not-submitted window. */
	isLaunching(runId: string): boolean;
	/** Cancel a queued/launching run abandoned by policy (synchronous transition). */
	cancelQueued(run: RunRecord, reason: string): void;
	/** Cancel and register a prepared run that never reached startRun. */
	cancelPrepared(run: RunRecord, fallbackReason: string): void;
}

export interface PlanExecutionNotificationPort {
	hasPlanWaiter(planId: string): boolean;
	claimRunForWait(run: RunRecord): void;
	publishRunSettled(run: RunRecord): void;
	notifyRunWaiters(run: RunRecord): void;
	publishPlanSettled(plan: PlanRecord): void;
	notifyPlanWaiters(plan: PlanRecord): void;
	notifyOperationalWarning(message: string): void;
	notifyWarning(message: string): void;
	persist(): Promise<void>;
	refreshStatusWidget(): void;
}

export interface PlanParentTakeoverTarget {
	run: RunRecord;
	plan: PlanRecord;
	step: PlanStepState;
	classification: WorkerFailureClassification;
	operationId: string;
	attempts: number;
	maxAttempts: number;
}

export interface PlanExecutionPorts {
	isShuttingDown(): boolean;
	getPlan(planId: string): PlanRecord | undefined;
	listPlans(): Iterable<PlanRecord>;
	runs: PlanExecutionRunPort;
	notifications: PlanExecutionNotificationPort;
	checkRoleEnabled(role: string, cwd?: string): PlanRoleCheck | undefined;
	offerParentTakeover(target: PlanParentTakeoverTarget): Promise<unknown>;
}

export interface PlanExecution {
	/** Launch the steps that are eligible right now (plan creation / reload). */
	launchReadySteps(plan: PlanRecord): Promise<void>;
	/** Prepare and start one step attempt. */
	launchStep(plan: PlanRecord, step: PlanStepState): Promise<void>;
	/** Apply one plan reduction: abandon cancelled work, persist, launch ready steps. */
	applyAdvance(plan: PlanRecord, advance: PlanAdvance): Promise<void>;
	/** Settle or cancel the plan step owned by a run. */
	advanceForRun(
		run: RunRecord,
		failure?: WorkerFailureClassification,
	): Promise<PlanAdvance | undefined>;
	/** One-shot reload reconciliation for every loaded plan. */
	reconcileLoadedPlans(): Promise<void>;
}

function runOperationId(run: RunRecord): string {
	return run.recovery?.operationId ?? run.stepId ?? run.id;
}

export function createPlanExecution(ports: PlanExecutionPorts): PlanExecution {
	const { runs: runPort, notifications } = ports;

	const abandonQueuedStep = async (plan: PlanRecord, step: PlanStepState, reason: string): Promise<void> => {
		const runId = step.runIds.at(-1);
		const run = runId ? runPort.get(runId) : undefined;
		// A step whose child is already alive is left to record its own outcome: the
		// failure policy only prevents further STARTS, and cancelling a live child is
		// `subagent_cancel`'s job (which also settles the plan step). `isLaunching`
		// covers the admitted-but-not-submitted window: the queue flipped the run to
		// `running` before its child command went out, and the launch path re-checks
		// this cancellation before submitting.
		if (!run || (run.status !== "queued" && !runPort.isLaunching(run.id))) return;
		abandonQueuedPlanStep(plan, step.id, Date.now());
		runPort.cancelQueued(run, reason);
	};

	const applyPlanAdvance = async (plan: PlanRecord, advance: PlanAdvance): Promise<void> => {
		// Whatever this reduction did, a plan that is no longer running releases the
		// callers waiting on `subagent_wait({ plan })`. Done before the early return
		// so a reduction that only recorded a late step outcome still releases them.
		notifications.notifyPlanWaiters(plan);
		if (!advance.changed) return;

		if (advance.stop) {
			// `stop` means no further step STARTS. Queued runs belong to steps that
			// were admitted but never got a child, so they are abandoned here; live
			// children keep running and record their own outcome — cancelling a live
			// child is `subagent_cancel`'s job, not a failure policy's.
			for (const stepId of queuedStopCandidates(plan)) {
				const step = plan.steps.find((candidate) => candidate.id === stepId);
				if (step) await abandonQueuedStep(plan, step, "Abandoned: the plan stopped after another step failed.");
			}
		}
		for (const stepId of advance.cancelled) {
			const step = plan.steps.find((candidate) => candidate.id === stepId);
			if (!step) continue;
			if (step.runIds.length > 0) await abandonQueuedStep(plan, step, "Abandoned: a dependency failed.");
		}

		await notifications.persist();
		notifications.publishPlanSettled(plan);

		for (const stepId of advance.launch) {
			if (plan.status !== "running") break;
			const step = plan.steps.find((candidate) => candidate.id === stepId);
			// Re-checked here, synchronously with `launchStep`'s own guard: a second
			// advance (a settlement landing right after `session_start`, or a
			// reconciliation) may have launched this step already, and `pending` is the
			// only truthful state to launch from.
			if (!step || step.status !== "pending") continue;
			if (step.attempts > 0) {
				notifications.notifyOperationalWarning(
					`Plan step "${step.id}" retry ${step.attempts + 1}/${step.retries + 1} scheduled after a retryable failure; original scope preserved.`,
				);
			}
			await launchStep(plan, step);
		}
		for (const candidate of advance.takeover ?? []) {
			const step = plan.steps.find((candidateStep) => candidateStep.id === candidate.stepId);
			if (!step) continue;
			const runId = candidate.runId ?? step.runIds.at(-1);
			const run = runId ? runPort.get(runId) : undefined;
			if (!run) continue;
			await ports.offerParentTakeover({
				run,
				plan,
				step,
				classification: candidate.classification,
				operationId: runOperationId(run),
				attempts: step.attempts,
				maxAttempts: step.retries + 1,
			});
		}
		notifications.notifyPlanWaiters(plan);
		notifications.refreshStatusWidget();
	};

	const launchStep = async (plan: PlanRecord, step: PlanStepState): Promise<void> => {
		if (plan.status !== "running" || step.status !== "pending") return;
		if (step.role) {
			const roleCheck = ports.checkRoleEnabled(step.role, step.cwd);
			if (roleCheck) {
				if (!roleCheck.allowed) {
					const reason = roleCheck.reason ?? `Subagent role "${step.role}" is disabled.`;
					await applyPlanAdvance(plan, rejectPendingPlanStep(plan, step.id, reason));
					return;
				}
				if (roleCheck.reason) notifications.notifyWarning(roleCheck.reason);
			}
		}
		const run = runPort.build(plan, step);
		if (notifications.hasPlanWaiter(plan.id)) notifications.claimRunForWait(run);
		if (!markStepLaunched(plan, step.id, run.id)) return;
		try {
			await runPort.prepare(run, plan, step);
			// A sibling failure under `failurePolicy: "stop"`, `subagent_cancel`, or
			// `session_shutdown` may have ended the plan or step while async setup
			// (`mkdir` / `writeFile` / handoff preparation) was in flight. Re-check
			// before `startRun(run)` so we never spawn an orphan worker.
			if (ports.isShuttingDown() || plan.status !== "running" || step.status !== "running") {
				const reason =
					plan.status === "failed"
						? "Abandoned: the plan stopped after another step failed."
						: ports.isShuttingDown()
							? "Cancelled: session shut down before the step launched."
							: "Cancelled: the plan was cancelled before the step launched.";
				cancelPreparedPlanStep(plan, step.id, reason, Date.now());
				runPort.cancelPrepared(run, step.error ?? plan.reason ?? "Cancelled before launch.");
				if (!ports.isShuttingDown() && plan.status === "running") {
					await applyPlanAdvance(plan, resolvePlan(plan));
				} else {
					notifications.publishPlanSettled(plan);
					notifications.notifyPlanWaiters(plan);
					await notifications.persist();
					notifications.refreshStatusWidget();
				}
				return;
			}
			await runPort.start(run);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const nonRetryable = Boolean(
				error && typeof error === "object" && (error as { workerNonRetryable?: unknown }).workerNonRetryable === true,
			);
			const launchUnavailable = Boolean(
				error && typeof error === "object" && (error as { workerLaunchUnavailable?: unknown }).workerLaunchUnavailable === true,
			);
			const failureMessage = nonRetryable ? message : `Failed to launch step ${step.id}: ${message}`;
			const classification = classifyWorkerFailure({
				status: "failed",
				error: failureMessage,
				failure: nonRetryable
					? { phase: "settled", authorizationDenied: true }
					: {
							phase: "launch",
							...(launchUnavailable ? { launchError: true, spawnError: true } : {}),
						},
			});
			await notifications.persist();
			await applyPlanAdvance(plan, failPlanStep(plan, step.id, failureMessage, Date.now(), classification));
		}
	};

	const launchReadySteps = async (plan: PlanRecord): Promise<void> => {
		for (const stepId of readyStepIds(plan)) {
			if (ports.isShuttingDown() || plan.status !== "running") break;
			const step = plan.steps.find((candidate) => candidate.id === stepId);
			if (step) await launchStep(plan, step);
		}
	};

	const advanceForRun = async (
		run: RunRecord,
		failure?: WorkerFailureClassification,
	): Promise<PlanAdvance | undefined> => {
		if (!run.planId || !run.stepId) return undefined;
		const plan = ports.getPlan(run.planId);
		if (!plan) return undefined;
		const advance =
			run.status === "cancelled"
				? cancelPlanStep(plan, run.stepId, `Cancelled: step "${run.stepId}" was cancelled.`)
				: run.status === "completed" || run.status === "failed"
					? settlePlanStep(plan, {
							stepId: run.stepId,
							runId: run.id,
							outcome: run.status,
							error: run.error,
							...(failure ? { failure } : {}),
						})
					: undefined;
		if (!advance) return undefined;
		await applyPlanAdvance(plan, advance);
		return advance;
	};

	const reconcileLoadedPlans = async (): Promise<void> => {
		for (const plan of [...ports.listPlans()]) {
			const runsByStep: Record<string, PlanStepRun[]> = {};
			for (const run of runPort.values()) {
				if (run.planId !== plan.id || !run.stepId) continue;
				(runsByStep[run.stepId] ??= []).push({
					runId: run.id,
					status: run.status,
					error: run.error,
					createdAt: run.createdAt,
					...(run.recovery?.classification ? { failure: run.recovery.classification } : {}),
				});
			}
			const { advance, recovered } = reconcilePlan(plan, runsByStep);
			if (recovered.length > 0) {
				console.error(`[subagent] plan ${plan.id} reconciled after reload: ${recovered.join("; ")}`);
			}
			await applyPlanAdvance(plan, advance);
		}
	};

	return {
		launchReadySteps,
		launchStep,
		applyAdvance: applyPlanAdvance,
		advanceForRun,
		reconcileLoadedPlans,
	};
}
