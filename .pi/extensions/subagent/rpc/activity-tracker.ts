// Worker activity tracker: tool evidence, edited files, passed commands and
// mutation timestamps. Independent of process lifetime and settlement.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { redactSecrets } from "../../orchestrator/events.ts";
import type { ChildPassedCommandSummary } from "../../orchestrator/events.ts";
import { extractNonZeroSkippedTestCount } from "../../orchestrator/skipped-tests.ts";
import { canonicalizePath, computeFileSha256Sync, resolveCanonicalPath } from "./paths.ts";
import { isRecord, extractToolResultText } from "./record-values.ts";
import { isNonMutatingBashCommand } from "./shell-command-classification.ts";
import {
	extractGitImplicitPathEvidence,
	extractMutatingBashPaths,
	splitShellCommandTokens,
} from "./shell-mutation-paths.ts";

const MAX_PASSED_COMMANDS = 50;
const MAX_PASSED_COMMAND_CHARS = 200;

function countTextLines(text: unknown): number {
	if (typeof text !== "string" || text.length === 0) return 0;
	const lines = text.split("\n");
	if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
	return lines.length;
}

export function createChildActivityTracker(now: () => number = Date.now, cwd?: string) {
	const canonicalCwd = cwd ? canonicalizePath(cwd) : undefined;
	const inFlight = new Map<string, { toolName: string; args: unknown }>();
	const editedFiles = new Map<string, { changedLines: number; lastEditAt: number; postEditHash: string | null }>();
	const passedCommands: ChildPassedCommandSummary[] = [];
	const mutatingBashPathEvidence = new Map<string, number>();
	let lastEditAt: number | undefined;
	let lastMutatingBashAt: number | undefined;

	return {
		onStart(event: { toolCallId?: unknown; toolName?: unknown; args?: unknown }): void {
			if (typeof event.toolCallId !== "string" || event.toolCallId.length === 0) return;
			const toolName = typeof event.toolName === "string" ? event.toolName : "";
			inFlight.set(event.toolCallId, { toolName, args: event.args });
		},
		onEnd(event: { toolCallId?: unknown; toolName?: unknown; isError?: unknown; args?: unknown; result?: unknown }): void {
			const callId = typeof event.toolCallId === "string" && event.toolCallId.length > 0 ? event.toolCallId : undefined;
			const started = callId ? inFlight.get(callId) : undefined;
			if (callId) inFlight.delete(callId);
			const toolName =
				typeof event.toolName === "string" && event.toolName.length > 0
					? event.toolName
					: started?.toolName ?? "";
			const args = isRecord(event.args) ? event.args : started?.args;
			if (!isRecord(args)) return;

			if (toolName === "bash" || toolName === "powershell") {
				const rawCommand = typeof args.command === "string" ? args.command.trim() : "";
				if (!rawCommand) return;
				const completedAt = now();
				if (!isNonMutatingBashCommand(rawCommand)) {
					lastMutatingBashAt = completedAt;
					// Shell text is evidence only for paths explicitly targeted by a
					// mutating shell operation. Reading or inspecting the shared tree
					// (cat, grep, failed/unknown readers) must not claim concurrent edits.
					const tokens = splitShellCommandTokens(rawCommand);
					for (const candidate of extractMutatingBashPaths(tokens, canonicalCwd)) {
						mutatingBashPathEvidence.set(candidate, completedAt);
					}
					if (event.isError !== true) {
						for (const gitPath of extractGitImplicitPathEvidence(tokens, canonicalCwd)) {
							mutatingBashPathEvidence.set(gitPath, completedAt);
						}
					}
				}
				if (event.isError === true) return;
				const outputText = extractToolResultText(event.result);
				const skippedCount = outputText ? extractNonZeroSkippedTestCount(outputText) : null;
				passedCommands.push({
					command: redactSecrets(rawCommand).slice(0, MAX_PASSED_COMMAND_CHARS),
					at: completedAt,
					...(skippedCount !== null ? { skippedCount } : {}),
				});
				if (passedCommands.length > MAX_PASSED_COMMANDS) {
					passedCommands.splice(0, passedCommands.length - MAX_PASSED_COMMANDS);
				}
				return;
			}

			if (event.isError === true) return;

			if (toolName === "edit" || toolName === "write") {
				const rawPath =
					typeof args.path === "string"
						? args.path
						: typeof args.file_path === "string"
							? args.file_path
							: "";
				const filePath = rawPath.trim();
				if (!filePath) return;
				let changedLines = 0;
				if (toolName === "edit") {
					if (Array.isArray(args.edits)) {
						for (const item of args.edits) {
							if (!isRecord(item)) continue;
							changedLines += Math.max(countTextLines(item.oldText), countTextLines(item.newText));
						}
					} else {
						changedLines = Math.max(countTextLines(args.oldText), countTextLines(args.newText));
					}
				} else {
					changedLines = countTextLines(args.content);
				}
				const editedAt = now();
				const resolvedPath = resolveCanonicalPath(canonicalCwd, filePath);
				const postEditHash = computeFileSha256Sync(resolvedPath);
				const prev = editedFiles.get(filePath);
				editedFiles.set(filePath, {
					changedLines: (prev?.changedLines ?? 0) + changedLines,
					lastEditAt: editedAt,
					postEditHash,
				});
				lastEditAt = editedAt;
				return;
			}
		},
		getLastMutatingBashAt(): number | undefined {
			return lastMutatingBashAt;
		},
		getMutatingBashPathEvidence(): Array<{ path: string; at: number }> {
			return Array.from(mutatingBashPathEvidence, ([evidencePath, at]) => ({ path: evidencePath, at }));
		},
		getPostEditHashes(): Map<string, string | null> {
			const latestByResolved = new Map<string, { lastEditAt: number; postEditHash: string | null }>();
			for (const [filePath, info] of editedFiles.entries()) {
				const resolvedPath = resolveCanonicalPath(canonicalCwd, filePath);
				const prev = latestByResolved.get(resolvedPath);
				if (!prev || info.lastEditAt >= prev.lastEditAt) {
					latestByResolved.set(resolvedPath, {
						lastEditAt: info.lastEditAt,
						postEditHash: info.postEditHash,
					});
				}
			}
			const result = new Map<string, string | null>();
			for (const [resolvedPath, info] of latestByResolved.entries()) {
				result.set(resolvedPath, info.postEditHash);
			}
			return result;
		},
		getSummary(): ChildActivitySummary | undefined {
			if (editedFiles.size === 0 && passedCommands.length === 0) return undefined;
			return {
				editedFiles: Array.from(editedFiles, ([filePath, info]) => ({
					path: filePath,
					changedLines: info.changedLines,
					lastEditAt: info.lastEditAt,
				})),
				passedCommands: [...passedCommands],
				...(lastEditAt !== undefined ? { lastEditAt } : {}),
			};
		},
	};
}
