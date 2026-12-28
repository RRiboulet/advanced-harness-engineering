// Settles the activity summary by merging worker-specific tracker evidence with
// attributed git working-tree snapshots at settlement time.

import * as path from "node:path";

import type { ChildActivitySummary } from "../../orchestrator/events.ts";
import { canAttributeGitObservedChanges } from "./activity-attribution.ts";
import type { createChildActivityTracker } from "./activity-tracker.ts";
import {
	captureGitSnapshot,
	diffGitSnapshots,
	type GitSnapshot,
} from "./git-snapshot.ts";
import { computeFileSha256, resolveCanonicalPath } from "./paths.ts";

export async function buildSettledActivitySummary(input: {
	activityTracker: ReturnType<typeof createChildActivityTracker>;
	captureGit: boolean;
	preGitSnapshotPromise: Promise<GitSnapshot | undefined>;
	cwd: string;
	canonicalCwd: string;
	role?: string;
}): Promise<ChildActivitySummary | undefined> {
	const { activityTracker, captureGit, preGitSnapshotPromise, cwd, canonicalCwd, role } = input;
	const base = activityTracker.getSummary();
	if (!captureGit) return base;
	const pathEvidence = activityTracker.getMutatingBashPathEvidence();
	const hadMutatingTool = pathEvidence.length > 0;
	if (
		!canAttributeGitObservedChanges({
			role,
			hadMutatingTool,
		})
	) {
		// Shared working-tree changes are not evidence about this worker. Keep
		// only worker-specific tool-event attribution; leave the rest unknown.
		return base;
	}
	const [pre, post] = await Promise.all([
		preGitSnapshotPromise,
		captureGitSnapshot(cwd).catch(() => undefined),
	]);
	const allGitEdits = await diffGitSnapshots(pre, post, canonicalCwd);
	const canonicalEvidence = pathEvidence.map((entry) => ({
		canonical: resolveCanonicalPath(canonicalCwd, entry.path),
		at: entry.at,
	}));
	const evidenceAtFor = (resolvedPath: string): number | undefined => {
		let matchedAt: number | undefined;
		for (const evidence of canonicalEvidence) {
			const rel = path.relative(evidence.canonical, resolvedPath);
			const isWithin = rel === "" || (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel));
			if (!isWithin) continue;
			matchedAt = matchedAt === undefined ? evidence.at : Math.max(matchedAt, evidence.at);
		}
		return matchedAt;
	}
	const gitEdits = allGitEdits.flatMap((edit) => {
		const at = evidenceAtFor(resolveCanonicalPath(canonicalCwd, edit.path));
		return at === undefined ? [] : [{ ...edit, evidenceAt: at }];
	});
	if (gitEdits.length === 0 && (!base || base.editedFiles.length === 0)) return base;

	const postEditHashes = activityTracker.getPostEditHashes();
	const mergedEditedFiles = base ? base.editedFiles.map((f) => ({ ...f })) : [];
	const indexByResolved = new Map<string, number>();
	for (let i = 0; i < mergedEditedFiles.length; i++) {
		indexByResolved.set(resolveCanonicalPath(canonicalCwd, mergedEditedFiles[i]!.path), i);
	}
	let changedAny = false;
	let latestGitEditAt: number | undefined;
	for (const ge of gitEdits) {
		const resolved = resolveCanonicalPath(canonicalCwd, ge.path);
		const existingIdx = indexByResolved.get(resolved);
		if (existingIdx !== undefined) {
			const existing = mergedEditedFiles[existingIdx]!;
			const mergedLines = Math.max(existing.changedLines, ge.changedLines);
			if (mergedLines > existing.changedLines) {
				existing.changedLines = mergedLines;
				changedAny = true;
			}
			continue;
		}
		indexByResolved.set(resolved, mergedEditedFiles.length);
		mergedEditedFiles.push({
			path: ge.path,
			changedLines: ge.changedLines,
			lastEditAt: ge.evidenceAt,
		});
		latestGitEditAt = Math.max(latestGitEditAt ?? 0, ge.evidenceAt);
		changedAny = true;
	}
	for (const entry of mergedEditedFiles) {
		const resolved = resolveCanonicalPath(canonicalCwd, entry.path);
		if (!postEditHashes.has(resolved)) continue;
		const evidenceAt = evidenceAtFor(resolved);
		if (evidenceAt === undefined) continue;
		const storedHash = postEditHashes.get(resolved);
		const currentHash = await computeFileSha256(resolved);
		if (currentHash !== storedHash) {
			const bumpedAt = Math.max(entry.lastEditAt, evidenceAt);
			if (bumpedAt > entry.lastEditAt) {
				entry.lastEditAt = bumpedAt;
			}
			latestGitEditAt = Math.max(latestGitEditAt ?? 0, bumpedAt);
			changedAny = true;
		}
	}
	if (!changedAny) return base;
	const summaryLastEditAt =
		latestGitEditAt !== undefined
			? Math.max(base?.lastEditAt ?? 0, latestGitEditAt)
			: base?.lastEditAt;
	return {
		editedFiles: mergedEditedFiles,
		passedCommands: base?.passedCommands ? [...base.passedCommands] : [],
		...(summaryLastEditAt !== undefined ? { lastEditAt: summaryLastEditAt } : {}),
	};
}
