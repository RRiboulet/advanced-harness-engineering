// Per-launch worker preparation and immutable launch-decision storage.
//
// Owns the parent instance's prepared worker launch decisions map. Briefs and
// handoff sessions are resolved through domain owners; this module only keeps
// the per-run decision handoff between brief preparation and launch.

import * as path from "node:path";
import { mkdir } from "node:fs/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { CapabilityRegistry } from "../../orchestrator/events.ts";
import type { RunRecord } from "../domain/run.ts";
import { prepareHandoffSession, requireInheritanceJustification } from "../domain/handoff-session.ts";
import {
	buildRunWorkerBrief,
	consumeRunWorkerLaunchDecision,
	writeRunWorkerBrief,
} from "../domain/worker-launch.ts";
import { usesSessionFile } from "../handoff.ts";
import type { WorkerBrief } from "../worker-brief.ts";
import type { WorkerLaunchDecision } from "../worker-authorization.ts";

export interface RunPreparationOptions {
	capabilityRegistry?: CapabilityRegistry;
}

export interface RunPreparer {
	/** Create a run's private run directory and empty session directory. */
	ensureRunDirectories(run: RunRecord): Promise<void>;
	/** Resolve and retain the immutable decision backing a run's brief. */
	buildBrief(run: RunRecord, ctx: ExtensionContext, activeTools: readonly string[]): WorkerBrief;
	/** Consume the prepared decision once, or resolve a fresh decision. */
	consumeLaunchDecision(
		run: RunRecord,
		ctx: ExtensionContext,
		activeTools: readonly string[],
	): WorkerLaunchDecision;
	/** Write `brief.json` and `task.md`, resolving the brief if absent. */
	writeBrief(run: RunRecord, ctx: ExtensionContext, activeTools: readonly string[]): Promise<void>;
	/** Prepare handoff session (when applicable), brief and artifact files. */
	prepareHandoffAndBrief(
		run: RunRecord,
		ctx: ExtensionContext,
		activeTools: readonly string[],
	): Promise<void>;
}

export function createRunPreparation(options: RunPreparationOptions = {}): RunPreparer {
	const preparedDecisions = new Map<string, WorkerLaunchDecision>();
	const { capabilityRegistry } = options;

	const ensureRunDirectories = async (run: RunRecord): Promise<void> => {
		await mkdir(run.runDir, { recursive: true, mode: 0o700 });
		await mkdir(path.join(run.runDir, "session"), { recursive: true, mode: 0o700 });
	};

	const buildBrief = (
		run: RunRecord,
		ctx: ExtensionContext,
		activeTools: readonly string[],
	): WorkerBrief =>
		buildRunWorkerBrief(run, ctx, activeTools, capabilityRegistry, preparedDecisions);

	const consumeLaunchDecision = (
		run: RunRecord,
		ctx: ExtensionContext,
		activeTools: readonly string[],
	): WorkerLaunchDecision =>
		consumeRunWorkerLaunchDecision(run, ctx, activeTools, capabilityRegistry, preparedDecisions);

	const writeBrief = (
		run: RunRecord,
		ctx: ExtensionContext,
		activeTools: readonly string[],
	): Promise<void> =>
		writeRunWorkerBrief(run, ctx, activeTools, capabilityRegistry, preparedDecisions);

	const prepareHandoffAndBrief = async (
		run: RunRecord,
		ctx: ExtensionContext,
		activeTools: readonly string[],
	): Promise<void> => {
		if (usesSessionFile(run.mode ?? "standalone")) {
			// Justification is a pre-dispatch gate: a refusal must not leave an
			// empty seed run directory behind as evidence of a launched worker.
			await requireInheritanceJustification(run, ctx);
			await ensureRunDirectories(run);
			run.workerBrief = buildBrief(run, ctx, activeTools);
			await prepareHandoffSession(run, ctx);
		} else {
			await ensureRunDirectories(run);
		}
		await writeBrief(run, ctx, activeTools);
	};

	return {
		ensureRunDirectories,
		buildBrief,
		consumeLaunchDecision,
		writeBrief,
		prepareHandoffAndBrief,
	};
}
