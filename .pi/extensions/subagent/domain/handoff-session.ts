// Handoff justification capture and session-file preparation for one run.
// Domain owner for inheritance approval scope and transcript baseline setup.

import { randomUUID } from "node:crypto";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	forkLiveBranch,
	seedLineageSession,
	usesSessionFile,
	type InheritanceJustification,
	type ParentBranchEntry,
} from "../handoff.ts";
import { workerLaunchScope } from "./worker-launch.ts";
import type { RunRecord } from "./run.ts";

/** Mark inheritance setup/provenance failures as nonretryable, not launch-unavailable. */
function inheritanceError(message: string): Error {
	const error = new Error(message);
	Object.defineProperty(error, "workerNonRetryable", { value: true });
	return error;
}

/** Record explicit user approval for the exact inheritance scope. */
export async function requireInheritanceJustification(
	run: RunRecord,
	ctx: ExtensionContext,
): Promise<InheritanceJustification> {
	const mode = run.mode ?? "standalone";
	const launch = workerLaunchScope(run, ctx);
	if (run.inheritanceJustification) {
		const existing = run.inheritanceJustification;
		if (existing.recordedBy !== "user" || !existing.justificationId.trim() || !existing.reason.trim()) {
			throw inheritanceError("Inheritance justification must be non-empty and recorded by the user.");
		}
		for (const field of ["parentSessionId", "workerId", "runId", "taskId", "repoId"] as const) {
			if (existing[field] !== launch[field]) throw inheritanceError(`Inheritance justification scope mismatch: ${field}`);
		}
		return existing;
	}
	if (!ctx.hasUI || typeof ctx.ui?.confirm !== "function") {
		throw inheritanceError(`${mode} inheritance requires a structured justification recorded by the user through an interactive UI.`);
	}
	const approved = await ctx.ui.confirm(
		"Approve worker transcript inheritance",
		`Allow ${mode} inheritance for this exact parent/worker/run/task/repo scope?\n${JSON.stringify(launch)}\n` +
			"The complete standalone brief is still required. Transcript content never supplies grants or widens authority.",
	);
	if (!approved) {
		throw inheritanceError(`${mode} inheritance requires a structured justification recorded by the user.`);
	}
	const justification: InheritanceJustification = {
		justificationId: `justification:${randomUUID()}`,
		recordedBy: "user",
		reason: `User explicitly approved ${mode} inheritance for this exact worker scope; transcript content grants no authority.`,
		...launch,
	};
	run.inheritanceJustification = justification;
	return justification;
}

/**
 * Materialise the child's session file for a handoff mode and record how many
 * leading lines the run inherited.
 *
 * Called at tool-call time rather than at launch: a queued run's parent keeps
 * talking while it waits, so snapshotting on dequeue would hand over a branch
 * that has already moved on. `usageFromLine` becomes the usage baseline, so
 * inherited turns are never charged to the child.
 */
export async function prepareHandoffSession(run: RunRecord, ctx: ExtensionContext): Promise<void> {
	// `resume` never reaches here: the `subagent` tool's enum excludes it and
	// `subagent_resume` handles its own baseline. See subagent_resume.
	const mode = run.mode ?? "standalone";
	if (!usesSessionFile(mode) || mode === "resume") return;
	await requireInheritanceJustification(run, ctx);

	const parentFile = ctx.sessionManager.getSessionFile();
	if (!parentFile) throw new Error("The parent session has no session file to hand off from.");
	const target = path.join(run.runDir, "session", `${mode}.jsonl`);

	if (mode === "lineage") {
		await seedLineageSession({ sessionFile: target, id: run.id, cwd: run.cwd, parentSession: parentFile });
		run.sessionFile = target;
		run.usageFromLine = 1; // header only
		return;
	}

	// `fork`: snapshot the parent's live branch. getBranch() returns
	// ancestors-first with the leaf last, which is exactly the order pi adopts
	// as the active branch on load. See handoff.ts for why forkFrom is not
	// used here.
	//
	// The live manager is used rather than re-opening the file: its leaf is the
	// pointer the user is actually on, and pi appends synchronously, so there is
	// nothing on disk that ctx does not already have. Falling back to the
	// reopened manager's leaf would silently reintroduce the wrong-branch trap,
	// because that value is just the file's last line.
	const leafId = ctx.sessionManager.getLeafId();
	if (!leafId) throw new Error("The parent session has no active branch to fork.");
	const branch = ctx.sessionManager.getBranch(leafId) as unknown as ParentBranchEntry[];
	if (branch.length === 0) throw new Error("The parent session has no conversation to fork.");
	const forked = await forkLiveBranch({ sessionFile: target, branch, id: run.id, cwd: run.cwd, parentSession: parentFile });
	run.sessionFile = forked.sessionFile;
	run.usageFromLine = 1 + forked.inheritedEntries; // header + inherited entries
}
