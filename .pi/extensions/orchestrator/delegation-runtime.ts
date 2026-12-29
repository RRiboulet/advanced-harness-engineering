/**
 * Pi-facing runtime wiring for the Pragmatic Orchestrator delegation workflow.
 *
 * Pure logic and config loading live in `delegation.ts`. This module owns only
 * session lifecycle hooks, in-place `subagent` tool_call patching, guardrail
 * enforcement/warnings, event bus subscriptions, and the `/delegation` command.
 *
 * Enforces `write`/`edit` blocks on `explore`/`research`/`oracle`/`reviewer`/`security-reviewer`
 * delegated workers while allowing unrestricted `bash` (subject to capability policy & mutation snapshots);
 * inert for other delegated worker roles (`isDelegatedWorker === true`).
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { getAgentDir, type ExtensionAPI, type ExtensionContext, type ToolExposure } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

interface QualityGateModule {
	RECEIPTS_FILENAME: string;
	getReceiptStatus: (cwd?: string, opts?: { configPath?: string }) => {
		treeHash: string;
		shortHash: string;
		passedChecks: string[];
		passedStages: string[];
	} | null;
}

const QUALITY_GATE_URL = new URL("../../../tools/quality-gate.mjs", import.meta.url);
let qualityGatePromise: Promise<QualityGateModule | undefined> | undefined;

function resolveQualityGatePath(): string | undefined {
	try {
		return fileURLToPath(QUALITY_GATE_URL);
	} catch {
		return undefined;
	}
}

async function loadQualityGateModule(): Promise<QualityGateModule | undefined> {
	if (!qualityGatePromise) {
		qualityGatePromise = (async () => {
			try {
				const qgPath = resolveQualityGatePath();
				if (!qgPath || !fs.existsSync(qgPath)) return undefined;
				const mod = (await import(QUALITY_GATE_URL.href)) as Partial<QualityGateModule>;
				if (typeof mod?.getReceiptStatus !== "function" || typeof mod?.RECEIPTS_FILENAME !== "string") {
					return undefined;
				}
				return {
					RECEIPTS_FILENAME: mod.RECEIPTS_FILENAME,
					getReceiptStatus: mod.getReceiptStatus,
				};
			} catch {
				return undefined;
			}
		})();
	}
	return qualityGatePromise;
}

import {
	DELEGATION_MODES,
	DELEGATION_SECTION,
	GATE_CRITICAL_ROLES,
	RECORD_REVIEW_TOOL,
	REVIEW_EVIDENCE_HEADER,
	applySubagentPatches,
	armTestsGateFailSafe,
	classifyCommitOrPrCommand,
	detectAnyCommitOrPrCommand,
	isChainedCommitWithNonReadOnlySegment,
	classifyTurn,
	configuredModelsFromRegistry,
	clearDirtyState,
	clearPendingReviewDispatches,
	createDelegationState,
	deletePendingReviewDispatch,
	evaluateCompletionGate,
	evaluateDiscovery,
	evaluateParentWrite,
	evaluateReviewDuplication,
	evaluateSubagentCall,
	evaluateSubagentResume,
	explainReadOnlyBashBlock,
	explainWorkerReadOnlyToolBlock,
	extractEditInfo,
	extractRequestedReviewEntries,
	formatCompactSkillsForPrompt,
	formatDelegationSection,
	formatDelegationStatus,
	formatLiveRunsSettlementMessage,
	formatReviewEvidenceBundle,
	formatTurnDirective,
	hasSettledReviewRun,
	isIgnoredArtifactPath,
	isReadOnlyBashAllowed,
	isReviewInspectionBashCommand,
	isVerifyCommand,
	normalizeFilePath,
	normalizeRoleName,
	normalizeWorktreeCwd,
	readDelegationConfig,
	reclassifyTurn,
	REVIEW_PROMPT_GENERATED_MAX_CHARS,
	recordChildSettled,
	recordFileMutation,
	recordFileMutations,
	recordMainModelReview,
	recordPassedCommand,
	recordPendingReviewDispatch,
	recordReviewInspection,
	recordRunStarted,
	recordRunsSnapshot,
	recordSteer,
	resetTurnState,
	resolveSteerRunId,
	restoreLiveReviewChangeKeys,
	restoreLiveReviewCwds,
	restoreSettledReviewRuns,
	snapshotLiveReviewChangeKeys,
	snapshotLiveReviewCwds,
	snapshotSettledReviewRuns,
	type DelegationConfig,
	type DelegationMode,
	type FileMutationEntry,
} from "./delegation.ts";
import { extractTextFromContent } from "./skipped-tests.ts";
import {
	ORCHESTRATION_EVENTS,
	isReadOnlyWorkerToolAllowed,
	isReadOnlyWorkerToolRole,
	subscribeOrchestrationEvent,
	type RunsSnapshotPayload,
} from "./events.ts";
import { isWorkerRole, ORCHESTRATOR_ROLE } from "./role.ts";
import type { ContextDeltaEmitter } from "./context-delta.ts";
import { resolveWorkspaceToolExposure } from "./workspace-runtime.ts";
import {
	FINDING_ACCEPTANCE_SYNTAX,
	REVIEW_FINDINGS_CONTRACT_HEADER,
	REVIEW_FINDINGS_ENTRY_TYPE,
	acceptReviewFindingsByUser,
	formatReviewContinuityPrompt,
	hasUnaccountedBlockingFindings,
	restoreReviewFindings,
	reviewChangeKey,
	serializeReviewFindings,
	summarizeOpenFindings,
	type ReviewFindingRecord,
} from "./review-findings.ts";

export const DELEGATION_GATE_MESSAGE_TYPE = "orchestrator-delegation-gate";
export const DELEGATION_STATUS_MESSAGE_TYPE = "orchestrator-delegation-status";
export const DELEGATION_TURN_MESSAGE_TYPE = "orchestrator-delegation-turn";
export const DELEGATION_WRITE_ENTRY = "orchestrator-delegation-write";

export interface DelegationRuntimeOptions {
	/** Delegated workers never enforce parent guardrails or register `/delegation`. */
	isDelegatedWorker?: boolean;
	/** Child subagent role (defaults to `process.env.PI_SUBAGENT_ROLE` read at init). */
	subagentRole?: string;
	getProjectVerificationCommand?: () => string | null;
	hasLiveRuns?: () => boolean;
	getLiveRunIds?: () => string[];
	isParked?: () => boolean;
	shouldParkOnLiveRuns?: (ctx: ExtensionContext) => boolean;
	parkForLiveRuns?: () => void;
	consumeOverride?: () => boolean;
	consumeSettleOverride?: () => boolean;
	hasSettleOverride?: () => boolean;
	getSettleOverrideReason?: () => string | undefined;
	isPolicyBlocked?: (event: object) => boolean;
	/** Append dynamic mode/budget state without rewriting the system-prompt prefix. */
	emitDelta?: ContextDeltaEmitter;
}

export interface DelegationRuntimeHandle {
	registerSettleGate: () => void;
	getConfig: (ctx?: ExtensionContext) => DelegationConfig;
	isEnforcing: () => boolean;
	hasPendingGate: () => boolean;
	hasAnyPendingGate: () => boolean;
	isCompletionGateSatisfied: (ctx?: ExtensionContext) => boolean;
	wasBlocked: (event: object) => boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toolResultText(content: unknown): string {
	return extractTextFromContent(content);
}

interface GitFileSnapshot {
	status: string;
	mtimeMs: number;
	size: number;
	diffLines: number;
}

interface GitWorkingTreeSnapshot {
	repoRoot: string;
	head: string | null;
	files: Map<string, GitFileSnapshot>;
}

type GitSnapshotResult =
	| { ok: true; snapshot: GitWorkingTreeSnapshot }
	| { ok: false; notGitRepo: true }
	| { ok: false; notGitRepo: false; error: string };

const SNAPSHOT_EXEC_OPTS = {
	encoding: "utf8" as const,
	timeout: 1500,
	maxBuffer: 2 * 1024 * 1024,
	stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
};

function describeExecError(err: unknown): { isNotGitRepo: boolean; message: string } {
	if (!err || typeof err !== "object") {
		return { isNotGitRepo: false, message: String(err) };
	}
	const e = err as { code?: unknown; killed?: unknown; signal?: unknown; status?: unknown; stderr?: unknown; message?: unknown };
	const stderr = typeof e.stderr === "string" ? e.stderr : Buffer.isBuffer(e.stderr) ? e.stderr.toString("utf8") : "";
	const msg = typeof e.message === "string" ? e.message : "";
	const isTimeoutOrOverflow =
		e.code === "ETIMEDOUT" ||
		e.code === "ENOBUFS" ||
		e.killed === true ||
		Boolean(e.signal) ||
		/maxBuffer/i.test(msg);
	if (!isTimeoutOrOverflow && e.status === 128 && /not a git repository/i.test(stderr || msg)) {
		return { isNotGitRepo: true, message: stderr || msg };
	}
	const reason = e.code === "ETIMEDOUT" || e.killed === true
		? "git command timed out"
		: e.code === "ENOBUFS" || /maxBuffer/i.test(msg)
			? "git output exceeded buffer limit"
			: (stderr.trim() || msg || "git command failed");
	return { isNotGitRepo: false, message: reason };
}

function parseNumstatZ(numstatRaw: string): Map<string, number> {
	const diffLinesMap = new Map<string, number>();
	if (!numstatRaw) return diffLinesMap;
	const numTokens = numstatRaw.split("\0");
	for (let i = 0; i < numTokens.length; i++) {
		const token = numTokens[i];
		if (!token) continue;
		const parts = token.split("\t");
		if (parts.length < 3) continue;
		const added = parts[0] === "-" ? 0 : Number.parseInt(parts[0]!, 10) || 0;
		const deleted = parts[1] === "-" ? 0 : Number.parseInt(parts[1]!, 10) || 0;
		let filePath = parts.slice(2).join("\t");
		if (!filePath && i + 2 < numTokens.length) {
			i += 2;
			filePath = numTokens[i] ?? "";
		}
		if (filePath) {
			diffLinesMap.set(filePath, (diffLinesMap.get(filePath) ?? 0) + added + deleted);
		}
	}
	return diffLinesMap;
}

function snapshotGitWorkingTree(cwd: string): GitSnapshotResult {
	const execOpts = { ...SNAPSHOT_EXEC_OPTS, cwd };
	let repoRoot: string;
	try {
		repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], execOpts).trim();
	} catch (err) {
		const info = describeExecError(err);
		if (info.isNotGitRepo) return { ok: false, notGitRepo: true };
		return { ok: false, notGitRepo: false, error: info.message };
	}
	if (!repoRoot) return { ok: false, notGitRepo: true };

	let head: string | null = null;
	try {
		const resolvedHead = execFileSync("git", ["rev-parse", "--verify", "HEAD"], execOpts).trim();
		head = resolvedHead || null;
	} catch (err) {
		const info = describeExecError(err);
		const e = err as { code?: unknown; killed?: unknown; status?: unknown; stderr?: unknown; message?: unknown };
		const isUnbornHead =
			!e?.killed &&
			e?.code !== "ETIMEDOUT" &&
			e?.code !== "ENOBUFS" &&
			(e?.status === 128 || e?.status === 1) &&
			/Needed a single revision|unknown revision|ambiguous argument 'HEAD'/i.test(
				`${typeof e?.stderr === "string" ? e.stderr : ""} ${info.message}`,
			);
		if (!isUnbornHead) {
			return { ok: false, notGitRepo: false, error: info.message };
		}
	}

	let statusRaw: string;
	try {
		statusRaw = execFileSync("git", ["status", "--porcelain=v1", "-uall", "-z"], execOpts);
	} catch (err) {
		const info = describeExecError(err);
		return { ok: false, notGitRepo: false, error: info.message };
	}

	const statusMap = new Map<string, string>();
	const tokens = statusRaw.split("\0");
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (!token || token.length < 4) continue;
		const xy = token.slice(0, 2);
		const filePath = token.slice(3);
		if (filePath) {
			statusMap.set(filePath, xy);
		}
		if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
			i += 1;
		}
	}

	let numstatRaw = "";
	try {
		numstatRaw = execFileSync(
			"git",
			head ? ["diff", "--numstat", "HEAD", "-z"] : ["diff", "--numstat", "-z"],
			execOpts,
		);
	} catch (err) {
		const info = describeExecError(err);
		return { ok: false, notGitRepo: false, error: info.message };
	}
	const diffLinesMap = parseNumstatZ(numstatRaw);

	const files = new Map<string, GitFileSnapshot>();
	for (const [relPath, status] of statusMap) {
		const absPath = path.resolve(repoRoot, relPath);
		let mtimeMs = -1;
		let size = -1;
		try {
			const st = fs.lstatSync(absPath);
			mtimeMs = st.mtimeMs;
			size = st.size;
		} catch {
			// Deleted or inaccessible
		}
		files.set(relPath, {
			status,
			mtimeMs,
			size,
			diffLines: diffLinesMap.get(relPath) ?? 0,
		});
	}

	return { ok: true, snapshot: { repoRoot, head, files } };
}

function estimateUntrackedLines(absPath: string): number {
	try {
		const st = fs.lstatSync(absPath);
		if (!st.isFile() || st.size === 0) return 1;
		const readBytes = Math.min(st.size, 256 * 1024);
		const fd = fs.openSync(absPath, "r");
		try {
			const buf = Buffer.allocUnsafe(readBytes);
			const bytesRead = fs.readSync(fd, buf, 0, readBytes, 0);
			let lines = 1;
			for (let i = 0; i < bytesRead; i++) {
				if (buf[i] === 0x0a) lines += 1;
			}
			return lines;
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return 1;
	}
}

export async function collectGitReviewEvidence(cwd: string): Promise<{
	diffStat: string;
	qualityReceipts?: {
		shortHash: string;
		passedChecks: string[];
		passedStages: string[];
	};
}> {
	const execOpts = {
		cwd,
		encoding: "utf8" as const,
		timeout: 3000,
		maxBuffer: 2 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
	};
	const runDiff = (argsWithHead: string[], argsFallback: string[]): string => {
		try {
			return execFileSync("git", argsWithHead, execOpts).trimEnd();
		} catch {
			try {
				return execFileSync("git", argsFallback, execOpts).trimEnd();
			} catch {
				return "";
			}
		}
	};
	try {
		const diffStat = runDiff(["diff", "--stat", "HEAD"], ["diff", "--stat"]);
		let qualityReceipts:
			| { shortHash: string; passedChecks: string[]; passedStages: string[] }
			| undefined;
		try {
			const qg = await loadQualityGateModule();
			if (qg) {
				const rawGitDir = execFileSync("git", ["rev-parse", "--git-dir"], execOpts).trim();
				if (rawGitDir) {
					const gitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(cwd, rawGitDir);
					if (fs.existsSync(path.join(gitDir, qg.RECEIPTS_FILENAME))) {
						const status = qg.getReceiptStatus(cwd);
						if (status && (status.passedChecks.length > 0 || status.passedStages.length > 0)) {
							qualityReceipts = {
								shortHash: status.shortHash,
								passedChecks: status.passedChecks,
								passedStages: status.passedStages,
							};
						}
					}
				}
			}
		} catch {
			// Best-effort receipt inspection; never fail review evidence collection
		}
		return qualityReceipts ? { diffStat, qualityReceipts } : { diffStat };
	} catch {
		return { diffStat: "" };
	}
}

function firstTextContent(content: unknown): string {
	if (!Array.isArray(content)) return "";
	for (const block of content) {
		if (isRecord(block) && block.type === "text" && typeof block.text === "string") return block.text;
	}
	return "";
}

/** Text of a custom message that starts a run (`event.message.content`), either
 *  a plain string or content blocks; "" when there is none. */
function customMessageText(message: unknown): string {
	if (!isRecord(message)) return "";
	if (typeof message.content === "string") return message.content;
	return firstTextContent(message.content);
}

function extractRunIdFromDetails(details: unknown): string {
	if (!isRecord(details)) return "";
	if (typeof details.runId === "string" && details.runId.trim()) return details.runId.trim();
	if (typeof details.id === "string" && details.id.trim()) return details.id.trim();
	return "";
}

function hasToolNamed(list: unknown, name: string): boolean {
	return Array.isArray(list) && list.some((item) => isRecord(item) && item.name === name);
}

function readHidParentWriteFromBranch(ctx?: ExtensionContext, hasActiveWrite = false): boolean {
	if (hasActiveWrite) return false;
	const getBranch = ctx?.sessionManager?.getBranch;
	if (typeof getBranch !== "function") return false;
	let branch: unknown;
	try {
		branch = getBranch.call(ctx.sessionManager);
	} catch {
		return false;
	}
	if (!Array.isArray(branch)) return false;
	let hidden = false;
	let pendingRestore = false;
	let transcriptHasWrite: boolean | undefined;
	for (const entry of branch) {
		if (!isRecord(entry)) continue;
		if (entry.type === "message" && isRecord(entry.message) && entry.message.role === "system") {
			if (transcriptHasWrite === undefined) transcriptHasWrite = false;
			if (hasToolNamed(entry.message.toolsRemoved, "write")) {
				transcriptHasWrite = false;
			}
			if (hasToolNamed(entry.message.toolsAdded, "write")) {
				transcriptHasWrite = true;
			}
			if (pendingRestore && hasToolNamed(entry.message.toolsAdded, "write")) {
				hidden = false;
				pendingRestore = false;
			}
			continue;
		}
		if (entry.type === "custom" && entry.customType === DELEGATION_WRITE_ENTRY) {
			if (!isRecord(entry.data)) continue;
			if (entry.data.hidden === true) {
				hidden = true;
				pendingRestore = false;
			} else if (entry.data.hidden === false) {
				if (hidden && transcriptHasWrite === false) {
					pendingRestore = true;
				} else {
					hidden = false;
					pendingRestore = false;
				}
			}
		}
	}
	return hidden;
}

function makeCanUseModel(registry: unknown): ((provider: string, model: string) => boolean) | undefined {
	if (!isRecord(registry)) return undefined;
	return (provider: string, model: string): boolean => {
		let resolvedModel: unknown;
		if (typeof registry.find === "function") {
			resolvedModel = registry.find(provider, model);
			if (!resolvedModel) return false;
		}
		if (resolvedModel !== undefined && typeof registry.hasConfiguredAuth === "function") {
			try {
				return Boolean(registry.hasConfiguredAuth(resolvedModel));
			} catch {
				return true;
			}
		}
		if (typeof registry.getProviderAuthStatus === "function") {
			try {
				const status = registry.getProviderAuthStatus(provider) as { configured?: boolean } | undefined;
				if (status && status.configured === false) return false;
			} catch {
				return true;
			}
		}
		return true;
	};
}

export function registerDelegationRuntime(
	pi: ExtensionAPI,
	options: DelegationRuntimeOptions = {},
): DelegationRuntimeHandle {
	const worker = options.isDelegatedWorker ?? isWorkerRole(ORCHESTRATOR_ROLE);
	if (worker) {
		const childRole = (options.subagentRole ?? process.env.PI_SUBAGENT_ROLE ?? "").trim().toLowerCase();
		if (isReadOnlyWorkerToolRole(childRole)) {
			pi.on("tool_call", async (event) => {
				const toolName = typeof event.toolName === "string" ? event.toolName.trim().toLowerCase() : "";
				if (!isReadOnlyWorkerToolAllowed(toolName)) {
					return { block: true, reason: explainWorkerReadOnlyToolBlock(toolName, childRole) };
				}
				return;
			});
		}
		return {
			registerSettleGate: () => {},
			isEnforcing: () => false,
			hasPendingGate: () => false,
			hasAnyPendingGate: () => false,
			isCompletionGateSatisfied: () => true,
			wasBlocked: () => false,
		};
	}

	let state = createDelegationState();
	let pendingReviewSeq = 0;
	const blockedToolCallEvents = new WeakSet<object>();
	const blockToolCall = (event: object, reason: string | undefined) => {
		blockedToolCallEvents.add(event);
		return { block: true as const, reason };
	};
	let cachedBaseConfig: DelegationConfig | null = null;
	let sessionModeOverride: DelegationMode | null = null;
	let pendingDirectTurn = false;
let pendingInputSource: "user" | "extension" | undefined;
	const sessionRoleEnabledOverrides = new Map<string, boolean>();
	let lastCwd: string | undefined;
	let lastSessionContext: ExtensionContext | undefined;
	let settleGateRegistered = false;
	let latestSnapshotRuns: RunsSnapshotPayload["runs"] = [];
	let latestSnapshotKnownRuns: NonNullable<RunsSnapshotPayload["knownRuns"]> = [];
	const warnedFallbacks = new Set<string>();
	const warnedConfigWarnings = new Set<string>();
	let warnedMissingSections = false;
	let hidParentWrite = false;
	const bashSnapshots = new Map<
		string,
		{ cwd: string; worktreeKey: string; snapshot: GitWorkingTreeSnapshot; sawLiveMutatingChild: boolean }
	>();
	const writePreCallChangedLines = new Map<string, number>();
	const liveMutatingRuns = new Map<string, string>();

	const isReadOnlyChildRole = (role?: string): boolean => isReadOnlyWorkerToolRole(role);

	// An unknown cwd must not wildcard-overlap every worktree and suppress
	// parent mutation accounting for unrelated work.
	const worktreesOverlap = (a: string, b: string): boolean => a !== "" && b !== "" && a === b;

	const markBashSnapshotsForWorktree = (wtKey: string): void => {
		for (const entry of bashSnapshots.values()) {
			if (worktreesOverlap(entry.worktreeKey, wtKey)) {
				entry.sawLiveMutatingChild = true;
			}
		}
	};

	const hasLiveMutatingChildInWorktree = (cwd: string): boolean => {
		if (liveMutatingRuns.size === 0) return false;
		const targetWt = normalizeWorktreeCwd(cwd);
		for (const wtKey of liveMutatingRuns.values()) {
			if (worktreesOverlap(wtKey, targetWt)) return true;
		}
		return false;
	};

	/** Refresh the active change identity at turn/settle boundaries; a branch
	 *  switch moves the gate to the current change and restores its own ledger. */
	const refreshReviewChangeKey = (ctx?: ExtensionContext, cwdOverride?: string): string => {
		const cwd = cwdOverride ?? ctx?.cwd ?? lastCwd;
		const key = cwd ? reviewChangeKey(cwd) : "";
		if (!key) return state.reviewChangeKey;
		const keyChanged = key !== state.reviewChangeKey;
		if (keyChanged) state.reviewChangeKey = key;
		let restoredCount = 0;
		try {
			const branch = ctx?.sessionManager?.getBranch?.() ?? [];
			const restored = restoreReviewFindings(branch, key);
			restoredCount = restored.length;
			if (keyChanged || restored.length > 0) {
				const merged = new Map<string, ReviewFindingRecord>();
				for (const finding of state.reviewFindings) {
					if (finding.changeKey === key) merged.set(finding.id, finding);
				}
				for (const finding of restored) {
					const existing = merged.get(finding.id);
					if (!existing || finding.updatedAt >= existing.updatedAt) merged.set(finding.id, finding);
				}
				state.reviewFindings = [
					...state.reviewFindings.filter((finding) => finding.changeKey !== key),
					...merged.values(),
				];
			}
		} catch {
			// Keep the in-memory ledger when the session branch is unavailable.
		}
		if (keyChanged || restoredCount > 0) {
			const summary = summarizeOpenFindings(state.reviewFindings, key);
			if (summary) {
				state.reviewFindingsBlocking = true;
				state.reviewVerified = false;
				state.lastReviewFindingsSummary = summary;
			} else if (keyChanged) {
				state.reviewFindingsBlocking = false;
				state.lastReviewFindingsSummary = undefined;
			}
		}
		return key;
	};

	const priorOpenFindingsForReview = (targetCwd: string, ctx: ExtensionContext): ReviewFindingRecord[] => {
		const key = reviewChangeKey(targetCwd);
		if (!key) return [];
		const byId = new Map<string, ReviewFindingRecord>();
		for (const finding of state.reviewFindings) {
			if (finding.changeKey === key) byId.set(finding.id, finding);
		}
		try {
			const branch = ctx.sessionManager?.getBranch?.() ?? [];
			for (const restored of restoreReviewFindings(branch, key)) {
				const existing = byId.get(restored.id);
				if (!existing || restored.updatedAt >= existing.updatedAt) byId.set(restored.id, restored);
			}
		} catch {
			// Best-effort session branch lookup; in-memory ledger still applies.
		}
		return [...byId.values()].filter((finding) => finding.disposition === "open");
	};

	const reloadBaseConfig = (ctx: ExtensionContext): DelegationConfig => {
		lastCwd = ctx.cwd;
		const read = readDelegationConfig(ctx.cwd, { trusted: ctx.isProjectTrusted() });
		cachedBaseConfig = read.config;
		for (const warning of read.warnings) {
			if (!warnedConfigWarnings.has(warning)) {
				warnedConfigWarnings.add(warning);
				ctx.ui?.notify?.(warning, "warning");
			}
		}
		return read.config;
	};

	const applySessionOverrides = (base: DelegationConfig): DelegationConfig => {
		let roles = base.roles;
		if (sessionRoleEnabledOverrides.size > 0) {
			const baseRoleKeys = new Set(Object.keys(base.roles).map((name) => name.toLowerCase()));
			for (const overrideKey of sessionRoleEnabledOverrides.keys()) {
				if (!baseRoleKeys.has(overrideKey)) {
					sessionRoleEnabledOverrides.delete(overrideKey);
				}
			}
		}
		if (sessionRoleEnabledOverrides.size > 0) {
			const nextRoles: Record<string, (typeof base.roles)[string]> = Object.create(null);
			for (const [name, spec] of Object.entries(base.roles)) {
				const override = sessionRoleEnabledOverrides.get(name.toLowerCase());
				nextRoles[name] = override !== undefined ? { ...spec, enabled: override } : spec;
			}
			roles = nextRoles;
		}
		if (sessionModeOverride === null && roles === base.roles) {
			return base;
		}
		return {
			...base,
			mode: sessionModeOverride ?? base.mode,
			roles,
		};
	};

	const effectiveConfig = (ctx?: ExtensionContext): DelegationConfig => {
		const base =
			cachedBaseConfig ?? (ctx ? reloadBaseConfig(ctx) : readDelegationConfig(lastCwd ?? process.cwd()).config);
		return applySessionOverrides(base);
	};

	const syncParentWriteTool = (ctx?: ExtensionContext): void => {
		if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
		let active: string[];
		try {
			active = pi.getActiveTools();
		} catch {
			return;
		}
		if (!Array.isArray(active)) return;

		const hasWrite = active.includes("write");
		if (hidParentWrite) {
			if (!hasWrite) {
				pi.setActiveTools([...active, "write"]);
			}
			hidParentWrite = false;
			pi.appendEntry?.(DELEGATION_WRITE_ENTRY, { hidden: false });
		}
	};

	const persistReviewFindings = (ctx?: ExtensionContext): void => {
		try {
			const key = ctx?.cwd
				? refreshReviewChangeKey(ctx)
				: state.reviewChangeKey || reviewChangeKey(lastCwd);
			if (!key) return;
			if (!state.reviewChangeKey) state.reviewChangeKey = key;
			const keys = new Set<string>([key]);
			for (const finding of state.reviewFindings) {
				if (finding.changeKey) keys.add(finding.changeKey);
			}
			for (const changeKey of keys) {
				const snapshot = serializeReviewFindings(changeKey, state.reviewFindings);
				if (snapshot.findings.length === 0) continue;
				pi.appendEntry?.(REVIEW_FINDINGS_ENTRY_TYPE, snapshot);
			}
		} catch {
			// Persistence is best-effort; the in-memory ledger still guards settlement.
		}
	};

	const acceptOpenFindingsOnUserOverride = (ctx?: ExtensionContext): void => {
		try {
			const key = ctx?.cwd
				? refreshReviewChangeKey(ctx)
				: state.reviewChangeKey || reviewChangeKey(lastCwd);
			if (!key) return;
			const next = acceptReviewFindingsByUser(state.reviewFindings, key, {
				reason: options.getSettleOverrideReason?.(),
				now: Date.now(),
			});
			if (next !== state.reviewFindings) state.reviewFindings = next;
			persistReviewFindings(ctx);
		} catch {
			// Explicit override still bypasses this settlement even if persistence fails.
		}
	};

	const resetSessionState = (ctx: ExtensionContext): void => {
		const prevRunLineage = state.runLineage;
		const prevRunRoles = state.runRoles;
		const prevLiveReviewRuns = state.liveReviewRuns;
		const prevLiveReviewCwds = snapshotLiveReviewCwds(state);
		const prevLiveReviewChangeKeys = snapshotLiveReviewChangeKeys(state);
		const prevSettledReviewRuns = snapshotSettledReviewRuns(state);
		state = createDelegationState();
		state.reviewChangeKey = reviewChangeKey(ctx.cwd);
		try {
			const branch = ctx.sessionManager?.getBranch?.() ?? [];
			state.reviewFindings = restoreReviewFindings(branch, state.reviewChangeKey);
			const restoredSummary = summarizeOpenFindings(state.reviewFindings, state.reviewChangeKey);
			if (restoredSummary) {
				state.reviewFindingsBlocking = true;
				state.lastReviewFindingsSummary = restoredSummary;
			}
		} catch {
			state.reviewFindings = [];
		}
		for (const [runId, rootId] of prevRunLineage) {
			state.runLineage.set(runId, rootId);
		}
		for (const [runId, role] of prevRunRoles) {
			state.runRoles.set(runId, role);
		}
		for (const [runId, role] of prevLiveReviewRuns) {
			state.liveReviewRuns.set(runId, role);
		}
		restoreLiveReviewCwds(state, prevLiveReviewCwds);
		restoreLiveReviewChangeKeys(state, prevLiveReviewChangeKeys);
		restoreSettledReviewRuns(state, prevSettledReviewRuns);
		if (latestSnapshotRuns.length > 0 || latestSnapshotKnownRuns.length > 0) {
			recordRunsSnapshot(state, {
				runs: latestSnapshotRuns,
				...(latestSnapshotKnownRuns.length > 0 ? { knownRuns: latestSnapshotKnownRuns } : {}),
				at: Date.now(),
			});
		}
		sessionModeOverride = null;
		pendingDirectTurn = false;
		pendingInputSource = undefined;
		sessionRoleEnabledOverrides.clear();
		warnedFallbacks.clear();
		warnedConfigWarnings.clear();
		warnedMissingSections = false;
		bashSnapshots.clear();
		writePreCallChangedLines.clear();
		liveMutatingRuns.clear();
		reloadBaseConfig(ctx);
		let hasActiveWrite = false;
		try {
			const active = pi.getActiveTools?.();
			hasActiveWrite = Array.isArray(active) && active.includes("write");
		} catch {
			hasActiveWrite = false;
		}
		hidParentWrite = readHidParentWriteFromBranch(ctx, hasActiveWrite);
		syncParentWriteTool(ctx);
	};

	const recordReviewToolDefinition = {
		name: RECORD_REVIEW_TOOL,
		label: "Record main-model review",
		description:
			"Record a main-model code review after inspecting post-edit diffs/files (`git diff` / `read`). Clears `code-review` gate on `pass` or `accepted_with_notes`; `fail` keeps it armed.",
		promptSnippet: "Record a main-model post-edit code review verdict after inspecting the diff",
		promptGuidelines: [
			"Inspect the post-edit diff (`git diff` / `read`) before calling; use `pass` or `accepted_with_notes` only when verified.",
		],
		parameters: Type.Object({
			verdict: Type.Union(
				[
					Type.Literal("pass"),
					Type.Literal("accepted_with_notes"),
					Type.Literal("fail"),
				],
				{ description: "Review outcome verdict: pass, accepted_with_notes, or fail" },
			),
			scope: Type.String({
				description: "Non-empty description of the inspected diff or files",
			}),
			summary: Type.String({
				description: "Findings summary or confirmation of clean review",
			}),
			inspectedPaths: Type.Optional(
				Type.Array(Type.String(), {
					description: "Optional list of file paths inspected during the review",
				}),
			),
		}),
		async execute(
			_toolCallId: string,
			params: Record<string, unknown>,
			_signal?: unknown,
			_onUpdate?: unknown,
			ctx?: ExtensionContext,
		) {
			if (ctx) lastSessionContext = ctx;
			if (ctx?.cwd) refreshReviewChangeKey(ctx);
			const result = recordMainModelReview(state, params, Date.now(), effectiveConfig(ctx));
			if (!result.ok || !result.review) {
				const error = result.error ?? "Failed to record review.";
				return {
					content: [{ type: "text" as const, text: error }],
					details: { ok: false, error },
					isError: true as const,
				};
			}
			const review = result.review;
			persistReviewFindings(ctx);
			const statusText =
				review.verdict === "fail"
					? `Recorded review (verdict=${review.verdict}; code-review gate remains armed until fixes are re-reviewed). Scope: ${review.scope}. Summary: ${review.summary}`
					: `Recorded review (verdict=${review.verdict}; reviewVerified=true). Scope: ${review.scope}. Summary: ${review.summary}`;
			return {
				content: [{ type: "text" as const, text: statusText }],
				details: {
					ok: true,
					review,
					reviewVerified: state.reviewVerified,
				},
			};
		},
	};

	let recordReviewToolRegistered = false;
	let appliedReviewExposure: ToolExposure | undefined;

	const registerRecordReviewTool = (): void => {
		let exposure: ToolExposure | undefined;
		try {
			if (typeof pi.getActiveTools === "function") {
				exposure = resolveWorkspaceToolExposure(pi.getActiveTools());
			}
		} catch (error) {
			console.error(
				`[orchestrator-delegation] could not resolve ${RECORD_REVIEW_TOOL} exposure: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (recordReviewToolRegistered && appliedReviewExposure === exposure) return;
		const wasDirect = recordReviewToolRegistered && appliedReviewExposure === undefined;
		recordReviewToolRegistered = true;
		appliedReviewExposure = exposure;
		pi.registerTool(exposure ? { ...recordReviewToolDefinition, exposure } : recordReviewToolDefinition);
		if (
			wasDirect &&
			exposure === "codemode" &&
			typeof pi.getActiveTools === "function" &&
			typeof pi.setActiveTools === "function"
		) {
			const currentActive = pi.getActiveTools();
			const nextActive = currentActive.filter((name) => name !== RECORD_REVIEW_TOOL);
			if (nextActive.length !== currentActive.length) {
				pi.setActiveTools(nextActive);
			}
		}
	};

	if (typeof pi.getActiveTools !== "function") {
		registerRecordReviewTool();
	} else {
		try {
			pi.getActiveTools();
			registerRecordReviewTool();
		} catch {
			// pi throws during extension load before the runtime binds; defer to `session_start`.
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		lastSessionContext = ctx;
		registerRecordReviewTool();
		resetSessionState(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		lastSessionContext = ctx;
		registerRecordReviewTool();
		resetSessionState(ctx);
	});

	pi.on("input", (event) => {
		pendingInputSource =
			event.source === "interactive" || event.source === "rpc" ? "user" : "extension";
	});

	pi.on("before_agent_start", async (event, ctx) => {
		lastSessionContext = ctx;
		registerRecordReviewTool();
		reloadBaseConfig(ctx);
		const config = effectiveConfig(ctx);

		// Wave 2-08 opt-in candidate: compact model-invocable skill metadata into a
		// cache-stable section. Default guidance leaves the prompt options
		// byte-for-byte untouched, and locked skills remain excluded.
		if (config.adaptiveGuidance === true) {
			const options = (event as { systemPromptOptions?: { sections?: unknown; skills?: unknown } })
				.systemPromptOptions;
			if (isRecord(options) && isRecord(options.sections) && Array.isArray(options.skills)) {
				const compactSkills = formatCompactSkillsForPrompt(
					options.skills as Parameters<typeof formatCompactSkillsForPrompt>[0],
				);
				if (compactSkills) options.sections.skills = compactSkills;
			}
		}

		const isPromptStart = typeof event.prompt === "string";
		const verifiedUserTurn = pendingInputSource === "user";
		pendingInputSource = undefined;
		let reclassified = false;
		if (isPromptStart) {
			const classification = classifyTurn(
				event.prompt,
				config,
				configuredModelsFromRegistry(ctx.modelRegistry),
			);
			if (!verifiedUserTurn) {
				// Only a verified user prompt can authorize an explicit model selection
				// or direct-mode bypass; extension-originated prompts are not trusted.
				classification.userModelSelection = undefined;
				classification.promptHasModelMention = false;
				classification.directBypass = false;
			}
			if (pendingDirectTurn && verifiedUserTurn) {
				pendingDirectTurn = false;
				classification.directBypass = true;
			}
			resetTurnState(state, classification);
		} else if (
			event.messageType === "custom" &&
			config.mode !== "off" &&
			!(isRecord(event.message) && event.message.customType === DELEGATION_TURN_MESSAGE_TYPE)
		) {
			// R3: a mid-turn custom message (wake/follow-up) whose text carries an
			// explicit task shape reclassifies the turn; the discovery budget
			// refills once per turn to the new mode's budget. Shape-less prose
			// (`shapeMatched` false) never reclassifies.
			const signal = customMessageText(event.message);
			if (signal.trim()) {
				const classification = classifyTurn(signal, config, configuredModelsFromRegistry(ctx.modelRegistry));
				if (classification.shapeMatched === true) {
					const reclassification = reclassifyTurn(state, config, classification);
					if (reclassification.changed) {
						reclassified = true;
					}
					if (reclassification.refilled) {
						ctx.ui?.notify?.(
							`Turn reclassified to "${state.turnMode}"; discovery budget refilled to ${state.discoveryBudget} calls for this turn.`,
							"info",
						);
					}
				}
			}
		}

		const dynamicContext = isPromptStart || event.messageType === "custom";
		let sectionText = "";
		if (dynamicContext && config.mode !== "off") {
			sectionText = formatDelegationSection(config);
			const cwd = ctx.cwd || process.cwd();
			const qualityYamlPath = path.join(cwd, ".agent", "quality.yaml");
			const qgPath = resolveQualityGatePath();
			if (qgPath && fs.existsSync(qualityYamlPath) && fs.existsSync(qgPath)) {
				const quotedQgPath = /[\s"'\\$`!#&*()|;<>?[\]{}~]/.test(qgPath)
					? `'${qgPath.replace(/'/g, `'\\''`)}'`
					: qgPath;
				sectionText += `\nQuality gate: run \`node ${quotedQgPath} --stage <stage>\` (caches passing .agent/quality.yaml checks by working-tree hash).`;
			}
		}

		if (dynamicContext && options.emitDelta) {
			// One producer emission covers the complete changed mode/budget state.
			// The runtime deduplicates identical builds and appends changes instead of
			// mutating sections.delegation or replacing the original prompt prefix.
			options.emitDelta({
				kind: "mode",
				payload: {
					source: "delegation",
					mode: config.mode,
					turnMode: state.turnMode,
					directBypass: state.directBypass,
					discovery: { count: state.discoveryCount, budget: state.discoveryBudget },
					section: config.mode === "off" ? null : sectionText,
					directive: config.mode === "off" ? null : formatTurnDirective(state, config),
				},
			});
		} else if (dynamicContext && config.mode !== "off") {
			// Standalone users of this runtime retain the legacy delivery contract.
			// The orchestrator supplies emitDelta and therefore never takes this path.
			const sections = event.systemPromptOptions?.sections;
			if (isRecord(sections)) {
				sections[DELEGATION_SECTION] = sectionText;
			} else if (!warnedMissingSections) {
				warnedMissingSections = true;
				ctx.ui?.notify?.(
					"Pragmatic Orchestrator delegation instructions could not be injected because systemPromptOptions.sections is unavailable.",
					"warning",
				);
			}
		}

		syncParentWriteTool(ctx);

		if (!options.emitDelta && (isPromptStart || reclassified) && config.mode !== "off") {
			return {
				message: {
					customType: DELEGATION_TURN_MESSAGE_TYPE,
					content: formatTurnDirective(state, config),
					display: false,
				},
			};
		}
	});

	pi.on("agent_settled", async (_event, ctx) => {
		lastSessionContext = ctx;
		if (state.directBypass) {
			state.directBypass = false;
			syncParentWriteTool(ctx);
		}
	});

	pi.on("tool_call", async (event, ctx) => {
		lastSessionContext = ctx;
		if (options.isPolicyBlocked?.(event)) return;
		const toolName = typeof event.toolName === "string" ? event.toolName : "";
		if (!toolName) return;

		const config = effectiveConfig(ctx);

		if (toolName === "subagent") {
			// In "off" mode, evaluateSubagentCall bypasses enforcement and warnings
			// while still resolving role-routing patches onto the call.
			const evalResult = evaluateSubagentCall(state, config, event.input, {
				canUseModel: makeCanUseModel(ctx.modelRegistry),
			});
			if (config.mode !== "off") {
				if (!evalResult.allowed && config.mode === "enforce") {
					return blockToolCall(event, evalResult.reason);
				}
				if (evalResult.reason) {
					ctx.ui?.notify?.(evalResult.reason, "warning");
				}
			}
			const dupResult = evaluateReviewDuplication(state, config, event.input, { defaultCwd: ctx.cwd });
			if (!dupResult.allowed && config.mode === "enforce") {
				if (!options.consumeOverride?.()) {
					return blockToolCall(event, dupResult.reason);
				}
			} else if (dupResult.reason && config.mode === "warn") {
				ctx.ui?.notify?.(dupResult.reason, "warning");
			}
			if (dupResult.requestedReviewRoles.length > 0) {
				const requestedEntries = extractRequestedReviewEntries(event.input, ctx.cwd);
				const pendingRole = dupResult.requestedReviewRoles.includes("security-reviewer")
					? "security-reviewer"
					: dupResult.requestedReviewRoles[0]!;
				const pendingKey =
					typeof event.toolCallId === "string" && event.toolCallId.trim().length > 0
						? event.toolCallId.trim()
						: `__pending_review_${++pendingReviewSeq}`;
				const changeKeysByCwdKey = new Map<string, string>();
				for (const entry of requestedEntries) {
					const entryPath = entry.cwdKey && entry.cwdKey !== "__default__" ? entry.cwdKey : ctx.cwd;
					const changeKey = entryPath ? reviewChangeKey(entryPath) : "";
					if (entry.cwdKey && changeKey) changeKeysByCwdKey.set(entry.cwdKey, changeKey);
				}
				recordPendingReviewDispatch(
					state,
					pendingKey,
					pendingRole,
					requestedEntries.map((e) => e.cwdKey),
					changeKeysByCwdKey,
				);
			}
			applySubagentPatches(evalResult.patches);
			for (const warning of evalResult.fallbackWarnings) {
				if (!warnedFallbacks.has(warning)) {
					warnedFallbacks.add(warning);
					ctx.ui?.notify?.(warning, "warning");
				}
			}
			if (config.mode !== "off" && isRecord(event.input)) {
				const topCwd =
					typeof event.input.cwd === "string" && event.input.cwd.trim()
						? path.resolve(ctx.cwd, event.input.cwd.trim())
						: ctx.cwd;
				const reviewEntries: Array<{ entry: Record<string, unknown>; targetCwd: string }> = [];
				if (Array.isArray(event.input.tasks)) {
					for (const item of event.input.tasks) {
						if (isRecord(item)) {
							const itemCwd =
								typeof item.cwd === "string" && item.cwd.trim()
									? path.resolve(ctx.cwd, item.cwd.trim())
									: topCwd;
							reviewEntries.push({ entry: item, targetCwd: itemCwd });
						}
					}
				}
				if (typeof event.input.role === "string" && event.input.role.trim()) {
					reviewEntries.push({ entry: event.input, targetCwd: topCwd });
				}
				const gitEvidenceByCwd = new Map<string, Awaited<ReturnType<typeof collectGitReviewEvidence>>>();
				for (const { entry, targetCwd } of reviewEntries) {
					const role = typeof entry.role === "string" ? normalizeRoleName(entry.role) : "";
					if (role !== "reviewer" && role !== "security-reviewer") continue;
					if (typeof entry.task !== "string") continue;
					const hasEvidenceBundle = entry.task.includes(REVIEW_EVIDENCE_HEADER);
					const hasContinuity = entry.task.includes(REVIEW_FINDINGS_CONTRACT_HEADER);
					if (hasEvidenceBundle && hasContinuity) continue;
					if (!hasEvidenceBundle) {
						let gitEvidence = gitEvidenceByCwd.get(targetCwd);
						if (!gitEvidence) {
							gitEvidence = await collectGitReviewEvidence(targetCwd);
							gitEvidenceByCwd.set(targetCwd, gitEvidence);
						}
						const originalTask = entry.task.trimEnd();
						const separator = originalTask ? "\n\n" : "";
						const remainingChars =
							REVIEW_PROMPT_GENERATED_MAX_CHARS - originalTask.length - separator.length;
						if (remainingChars <= 0) continue;
						const sections: string[] = [];
						if (!hasContinuity) {
							const priorOpenFindings = priorOpenFindingsForReview(targetCwd, ctx);
							sections.push(formatReviewContinuityPrompt(priorOpenFindings, { maxChars: remainingChars }));
						}
						const usedChars = sections.join("\n\n").length;
						const bundleBudget = remainingChars - usedChars - (sections.length > 0 ? 2 : 0);
						if (bundleBudget > 0) {
							const bundle = formatReviewEvidenceBundle({
								changedFiles: [...state.dirtyReviewFiles],
								changedLines: state.dirtyReviewLines,
								verifiedCommands: state.verifiedCommandsSinceLastEdit,
								skippedTestWarnings: state.skippedTestWarnings,
								diffStat: gitEvidence.diffStat,
								qualityReceipts: gitEvidence.qualityReceipts,
								maxChars: bundleBudget,
							});
							if (bundle) sections.push(bundle);
						}
						if (sections.length > 0) {
							const generated = sections.join("\n\n");
							entry.task = originalTask ? `${originalTask}${separator}${generated}` : generated;
						}
					} else {
						// The evidence bundle is already present, but an ordinary bundled
						// reviewer still needs the shared continuity contract and history.
						const originalTask = entry.task.trimEnd();
						const separator = originalTask ? "\n\n" : "";
						const remainingChars =
							REVIEW_PROMPT_GENERATED_MAX_CHARS - originalTask.length - separator.length;
						if (remainingChars <= 0) continue;
						const continuity = formatReviewContinuityPrompt(
							priorOpenFindingsForReview(targetCwd, ctx),
							{ maxChars: remainingChars },
						);
						entry.task = originalTask ? `${originalTask}${separator}${continuity}` : continuity;
					}
				}
			}
			return;
		}

		if (toolName === "write") {
			const callId = typeof event.toolCallId === "string" ? event.toolCallId.trim() : "";
			if (callId) {
				writePreCallChangedLines.set(callId, extractEditInfo("write", event.input, ctx.cwd).changedLines);
			}
		}

		if (config.mode === "off" || state.directBypass) return;

		if (config.discoveryTools.includes(toolName)) {
			const agentDir = getAgentDir();
			const subagentRoot = path.join(agentDir, "subagents");
			const legacySubagentRoot = path.join(agentDir, "tmux-subagents");
			const result = evaluateDiscovery(state, config, toolName, {
				input: event.input,
				cwd: ctx.cwd,
				subagentArtifactRoot: [subagentRoot, legacySubagentRoot],
			});
			if (!result.allowed) {
				if (config.mode === "enforce") return blockToolCall(event, result.reason);
				if (config.mode === "warn") ctx.ui?.notify?.(result.reason ?? "Discovery budget exceeded.", "warning");
				return;
			}
			// R1: first same-rule violation in the turn proceeds with a steering warning
			if (result.warning) ctx.ui?.notify?.(result.warning, "warning");
			return;
		}

		if (toolName === "write" || toolName === "edit") {
			const callId = typeof event.toolCallId === "string" ? event.toolCallId.trim() : "";
			const result = evaluateParentWrite(state, config, toolName, event.input, ctx.cwd);
			if (!result.allowed && config.mode === "enforce") {
				if (toolName === "write" && callId) writePreCallChangedLines.delete(callId);
				return blockToolCall(event, result.reason);
			}
			if (toolName === "write" && callId) {
				writePreCallChangedLines.set(callId, result.changedLines);
			}
			if (!result.allowed) {
				if (config.mode === "warn") ctx.ui?.notify?.(result.reason ?? "Parent edit cap exceeded.", "warning");
				return;
			}
			// R1: first same-rule violation in the turn proceeds with a steering warning
			if (result.warning) ctx.ui?.notify?.(result.warning, "warning");
			return;
		}

		if (toolName === "bash" || toolName === "powershell") {
			const cmd = isRecord(event.input) && typeof event.input.command === "string" ? event.input.command : "";
			const commitOrPrKind = detectAnyCommitOrPrCommand(cmd);
			if (commitOrPrKind !== null) {
				const gate = evaluateCompletionGate(state, config);
				if (gate.pending.length > 0) {
					if (config.mode === "enforce") {
						if (options.consumeOverride?.()) {
							clearDirtyState(state);
							return;
						}
						return blockToolCall(event, gate.reason);
					}
					if (config.mode === "warn") ctx.ui?.notify?.(gate.reason, "warning");
				}
				if (
					commitOrPrKind === "commit" &&
					config.mode === "enforce" &&
					isChainedCommitWithNonReadOnlySegment(cmd)
				) {
					if (options.consumeOverride?.()) return;
					return blockToolCall(
						event,
						"Blocked chained bash command combining git commit with non-read-only segments. Run edits/tests separately, verify/review changes, and then run `git commit` on its own.",
					);
				}
				// Plain commits clear dirty state on success; chained/wrapped commit commands
				// still get snapshotted below so trailing file mutations are tracked.
				if (classifyCommitOrPrCommand(cmd) === "commit") return;
			}
			if (config.mode === "enforce") {
				const callId = typeof event.toolCallId === "string" ? event.toolCallId.trim() : "";
				if (callId && !isReadOnlyBashAllowed(cmd) && !hasLiveMutatingChildInWorktree(ctx.cwd)) {
					const snapRes = snapshotGitWorkingTree(ctx.cwd);
					if (snapRes.ok) {
						bashSnapshots.set(callId, {
							cwd: ctx.cwd,
							worktreeKey: normalizeWorktreeCwd(ctx.cwd),
							snapshot: snapRes.snapshot,
							sawLiveMutatingChild: false,
						});
					} else if (!snapRes.notGitRepo) {
						ctx.ui?.notify?.(
							`Git working-tree snapshot failed (${snapRes.error}); arming tests gate as a fail-safe.`,
							"warning",
						);
						armTestsGateFailSafe(state, Date.now(), ctx.cwd);
					}
				}
				return;
			}
			if (!isReadOnlyBashAllowed(cmd)) {
				const reason = explainReadOnlyBashBlock(cmd);
				if (config.mode === "warn") ctx.ui?.notify?.(reason, "warning");
			}
			return;
		}

		if (toolName === "subagent_interrupt" || toolName === "subagent_resume") {
			if (toolName === "subagent_resume") {
				const resumeEval = evaluateSubagentResume(state, config, event.input);
				if (!resumeEval.allowed && config.mode === "enforce") {
					return blockToolCall(event, resumeEval.reason);
				}
				if (resumeEval.reason && config.mode === "warn") {
					ctx.ui?.notify?.(resumeEval.reason, "warning");
				}
			}
			const steer = recordSteer(state, config, toolName, event.input);
			if (steer.count > 0 && typeof event.toolCallId === "string" && event.toolCallId) {
				state.countedSteerToolCallIds.add(event.toolCallId);
			}
			if (steer.newlyUnlocked) {
				syncParentWriteTool(ctx);
				ctx.ui?.notify?.(
					`Direct parent editing unlocked for this turn after ${steer.count} steers.`,
					"info",
				);
			}
		}
	});

	const clearPendingReviewDispatch = (toolCallId: unknown): void => {
		if (typeof toolCallId === "string" && toolCallId.trim()) {
			deletePendingReviewDispatch(state, toolCallId.trim());
			return;
		}
		for (const key of state.pendingReviewDispatches.keys()) {
			if (key.startsWith("__pending_review_")) {
				deletePendingReviewDispatch(state, key);
				break;
			}
		}
	};

	pi.on("tool_execution_end", async (event) => {
		if (event.toolName === "subagent") {
			clearPendingReviewDispatch(event.toolCallId);
		}
	});

	pi.on("agent_end", async () => {
		clearPendingReviewDispatches(state);
		bashSnapshots.clear();
	});

	const reconcileBashSnapshot = (
		toolCallId: unknown,
		config: DelegationConfig,
		cwd: string,
		ctx?: ExtensionContext,
		timestampMs?: number,
	): void => {
		const callId = typeof toolCallId === "string" ? toolCallId.trim() : "";
		if (!callId) return;
		const pre = bashSnapshots.get(callId);
		if (!pre) return;
		bashSnapshots.delete(callId);
		if (config.mode !== "enforce" || state.directBypass) return;
		if (pre.sawLiveMutatingChild || hasLiveMutatingChildInWorktree(pre.cwd)) return;

		const now = timestampMs ?? Date.now();
		const postRes = snapshotGitWorkingTree(pre.cwd);
		if (!postRes.ok) {
			if (!postRes.notGitRepo) {
				ctx?.ui?.notify?.(
					`Git working-tree snapshot failed (${postRes.error}); arming tests gate as a fail-safe.`,
					"warning",
				);
				armTestsGateFailSafe(state, now, pre.cwd);
			}
			return;
		}
		const post = postRes.snapshot;

		const detectedMutations: FileMutationEntry[] = [];
		const artifactBaseCwd = post.repoRoot || pre.cwd;
		const recordDetectedMutation = (absPath: string, changedLines: number): void => {
			if (isIgnoredArtifactPath(absPath, config, artifactBaseCwd)) return;
			const lines = Math.max(1, changedLines);
			detectedMutations.push({ filePath: absPath, changedLines: lines, at: now, cwd });
			if (config.mode === "enforce") {
				const norm = normalizeFilePath(absPath, cwd);
				if (norm) state.editedFilesThisTurn.add(norm);
				state.editedLinesThisTurn += lines;
			}
		};

		const headMoveCreatedCommit = (repoCwd: string, preHead: string | null, postHead: string): boolean => {
			try {
				const reflogRaw = execFileSync(
					"git",
					["log", "-g", "-n", "20", "--format=%H%x09%gs", "HEAD"],
					{ ...SNAPSHOT_EXEC_OPTS, cwd: repoCwd },
				);
				const lines = reflogRaw.split(/\r?\n/).filter((l) => l.length > 0);
				if (lines.length === 0) return true; // reflog disabled; fail safe
				let sawPost = false;
				for (const line of lines) {
					const tab = line.indexOf("\t");
					if (tab < 0) continue;
					const hash = line.slice(0, tab).trim();
					const subject = line.slice(tab + 1).trim();
					if (!sawPost) {
						if (hash === postHead) sawPost = true;
						else continue;
					}
					if (preHead && hash === preHead) break;
					if (/^commit(?:\s*\([^)]*\))?:/i.test(subject)) return true;
				}
				return false;
			} catch {
				return true; // fail safe if reflog cannot be read
			}
		};

		if (
			pre.snapshot.head !== post.head &&
			post.head &&
			headMoveCreatedCommit(pre.cwd, pre.snapshot.head, post.head)
		) {
			try {
				const diffArgs = pre.snapshot.head
					? ["diff", "--numstat", "-z", `${pre.snapshot.head}..${post.head}`]
					: ["diff-tree", "--no-commit-id", "--numstat", "-r", "-z", "--root", post.head];
				const headDiffRaw = execFileSync("git", diffArgs, { ...SNAPSHOT_EXEC_OPTS, cwd: pre.cwd });
				const headDiffMap = parseNumstatZ(headDiffRaw);
				for (const [relPath, changedLines] of headDiffMap) {
					const absPath = path.resolve(post.repoRoot, relPath);
					recordDetectedMutation(absPath, changedLines);
				}
			} catch (err) {
				const info = describeExecError(err);
				ctx?.ui?.notify?.(
					`Git HEAD diff failed (${info.message}); arming tests gate as a fail-safe.`,
					"warning",
				);
				armTestsGateFailSafe(state, now, pre.cwd);
			}
		}

		for (const [relPath, postFile] of post.files) {
			const preFile = pre.snapshot.files.get(relPath);
			const absPath = path.resolve(post.repoRoot, relPath);
			if (isIgnoredArtifactPath(absPath, config, artifactBaseCwd)) continue;
			if (!preFile) {
				const changedLines =
					postFile.diffLines > 0
						? postFile.diffLines
						: postFile.status === "??"
							? estimateUntrackedLines(absPath)
							: 1;
				recordDetectedMutation(absPath, changedLines);
				continue;
			}
			if (
				preFile.status !== postFile.status ||
				preFile.mtimeMs !== postFile.mtimeMs ||
				preFile.size !== postFile.size ||
				preFile.diffLines !== postFile.diffLines
			) {
				const delta = Math.abs(postFile.diffLines - preFile.diffLines);
				const changedLines = postFile.diffLines > 0 ? Math.max(delta, postFile.diffLines) : delta;
				recordDetectedMutation(absPath, changedLines);
			}
		}

		if (detectedMutations.length > 0) {
			recordFileMutations(state, config, detectedMutations);
		}
	};

	pi.on("tool_result", async (event, ctx) => {
		lastSessionContext = ctx;
		if (event.isError === true) {
			if (event.toolName === "subagent") {
				clearPendingReviewDispatch(event.toolCallId);
			}
			if (event.toolName === "write") {
				const callId = typeof event.toolCallId === "string" ? event.toolCallId.trim() : "";
				if (callId) writePreCallChangedLines.delete(callId);
			}
			if (event.toolName === "bash" || event.toolName === "powershell") {
				reconcileBashSnapshot(event.toolCallId, effectiveConfig(ctx), ctx.cwd, ctx);
			}
			return;
		}
		const toolName = typeof event.toolName === "string" ? event.toolName : "";
		if (!toolName) return;

		const config = effectiveConfig(ctx);
		const input = isRecord(event.input) ? event.input : {};

		if (toolName === "read") {
			const rawPath =
				typeof input.path === "string" ? input.path : typeof input.file_path === "string" ? input.file_path : "";
			const norm = normalizeFilePath(rawPath, ctx.cwd);
			if (norm) {
				state.viewedFiles.add(norm);
				recordReviewInspection(state, Date.now());
			}
			return;
		}

		if (toolName === "edit" || toolName === "write") {
			const callId = typeof event.toolCallId === "string" ? event.toolCallId.trim() : "";
			const preChangedLines = callId ? writePreCallChangedLines.get(callId) : undefined;
			if (callId) writePreCallChangedLines.delete(callId);
			const info = extractEditInfo(toolName, input, ctx.cwd);
			const changedLines = toolName === "write" && preChangedLines !== undefined ? preChangedLines : info.changedLines;
			if (info.path) {
				recordFileMutation(state, config, info.path, changedLines, Date.now(), ctx.cwd);
			}
			return;
		}

		if (toolName === "bash" || toolName === "powershell") {
			const cmd = typeof input.command === "string" ? input.command : "";
			if (classifyCommitOrPrCommand(cmd) === "commit") {
				const callId = typeof event.toolCallId === "string" ? event.toolCallId.trim() : "";
				if (callId) bashSnapshots.delete(callId);
				clearDirtyState(state);
			} else {
				const now = Date.now();
				recordPassedCommand(
					state,
					config,
					cmd,
					now,
					options.getProjectVerificationCommand?.() ?? null,
					ctx.cwd,
					toolResultText(event.content),
				);
				if (isReviewInspectionBashCommand(cmd)) {
					recordReviewInspection(state, now);
				}
				// Reconcile after recording verify command so if a test script mutated files,
				// the post-test mutation re-arms tests/review with a newer timestamp.
				reconcileBashSnapshot(event.toolCallId, config, ctx.cwd, ctx, now + 1);
			}
			return;
		}
	});

	const registerSettleGate = (): void => {
		if (settleGateRegistered) return;
		settleGateRegistered = true;
		pi.on("agent_before_settle", async (event, ctx) => {
			lastSessionContext = ctx;
			if (event.outcome !== undefined && event.outcome !== "completed") return;
			const config = effectiveConfig(ctx);
			if (config.mode === "off") return;
			refreshReviewChangeKey(ctx);

			const liveIds = options.getLiveRunIds?.() ?? [];
			const liveActive = liveIds.length > 0 || (options.hasLiveRuns?.() ?? false);
			const gate = evaluateCompletionGate(state, config);

			if (liveActive) {
				if (options.isParked?.()) {
					return;
				}

				const liveMessage = formatLiveRunsSettlementMessage(
					liveIds,
					gate.pending.length > 0 ? gate.reason : undefined,
				);
				const liveOpenBlockers = hasUnaccountedBlockingFindings(state.reviewFindings, state.reviewChangeKey);
				if (state.directBypass || config.mode === "warn") {
					ctx.ui?.notify?.(liveMessage, "warning");
					return;
				}
				if (state.settleBlocksThisTurn >= config.settleAttemptCap && !liveOpenBlockers) {
					ctx.ui?.notify?.(liveMessage, "warning");
					return;
				}
				if ((options.consumeSettleOverride ?? options.consumeOverride)?.()) {
					// A live-run override is a one-shot bypass, never acceptance of
					// unrelated review findings.
					return;
				}

				if (options.shouldParkOnLiveRuns?.(ctx)) {
					options.parkForLiveRuns?.();
					return;
				}

				state.settleBlocksThisTurn += 1;
				ctx.ui?.notify?.(liveMessage, "warning");
				const prior = Array.isArray(event.entries) ? event.entries : [];
				return {
					continue: true,
					entries: [
						...prior,
						{
							type: "custom_message" as const,
							customType: DELEGATION_GATE_MESSAGE_TYPE,
							content: liveMessage,
							display: true,
						},
					],
				};
			}

			if (gate.pending.length === 0) return;

			const openLedgerBlockers = hasUnaccountedBlockingFindings(state.reviewFindings, state.reviewChangeKey);
			if (!state.mutatedFilesThisTurn && !openLedgerBlockers) {
				return;
			}

			if (state.directBypass || config.mode === "warn") {
				ctx.ui?.notify?.(gate.reason, "warning");
				return;
			}

			// Unresolved ledger blockers are not ordinary bounded steering retries:
			// the attempt cap and disabled roles cannot turn them into a settlement.
			if (openLedgerBlockers) {
				if ((options.consumeSettleOverride ?? options.consumeOverride)?.()) {
					acceptOpenFindingsOnUserOverride(ctx);
					clearDirtyState(state);
					return;
				}
				const openBlockingSummary =
					summarizeOpenFindings(state.reviewFindings, state.reviewChangeKey) ?? "open review findings";
				const capNotice =
					state.settleBlocksThisTurn >= config.settleAttemptCap
						? ` The settle attempt cap (${config.settleAttemptCap}) is exhausted, but unresolved blocking findings cannot settle automatically; this stays blocked until they are fixed or explicitly accepted by the user.`
						: "";
				const blockedMessage =
					`${gate.reason || `Settlement blocked by unresolved blocking review findings: ${openBlockingSummary}. Fix the blocking findings and run a delta re-review before settling.`} ` +
					`Settlement remains blocked while unresolved blocking review findings remain; fix them and run a delta re-review, or have the user explicitly run \`/gate override ${FINDING_ACCEPTANCE_SYNTAX}\` to accept deferred risk for exact finding id(s).` +
					capNotice;
				state.settleBlocksThisTurn += 1;
				ctx.ui?.notify?.(blockedMessage, "warning");
				const prior = Array.isArray(event.entries) ? event.entries : [];
				return {
					continue: true,
					entries: [
						...prior,
						{
							type: "custom_message" as const,
							customType: DELEGATION_GATE_MESSAGE_TYPE,
							content: blockedMessage,
							display: true,
						},
					],
				};
			}

			if (gate.satisfiablePending.length === 0) {
				ctx.ui?.notify?.(gate.reason, "warning");
				return;
			}

			if (state.settleBlocksThisTurn >= config.settleAttemptCap) {
				return;
			}

			if ((options.consumeSettleOverride ?? options.consumeOverride)?.()) {
				clearDirtyState(state);
				return;
			}

			state.settleBlocksThisTurn += 1;
			const prior = Array.isArray(event.entries) ? event.entries : [];
			return {
				continue: true,
				entries: [
					...prior,
					{
						type: "custom_message" as const,
						customType: DELEGATION_GATE_MESSAGE_TYPE,
						content: gate.reason,
						display: true,
					},
				],
			};
		});
	};

	subscribeOrchestrationEvent(pi, ORCHESTRATION_EVENTS.runStarted, (payload) => {
		recordRunStarted(state, payload);
		const runId = typeof payload.runId === "string" ? payload.runId.trim() : "";
		if (runId) {
			const role = (typeof payload.role === "string" ? payload.role : undefined) ?? state.runRoles.get(runId);
			if (!isReadOnlyChildRole(role)) {
				const wtKey = typeof payload.cwd === "string" && payload.cwd.trim() ? normalizeWorktreeCwd(payload.cwd) : "";
				if (wtKey) {
					liveMutatingRuns.set(runId, wtKey);
					markBashSnapshotsForWorktree(wtKey);
				}
			}
		}
	});

	subscribeOrchestrationEvent(pi, ORCHESTRATION_EVENTS.runsSnapshot, (payload) => {
		latestSnapshotRuns = Array.isArray(payload.runs) ? payload.runs.map((r) => ({ ...r })) : [];
		latestSnapshotKnownRuns = Array.isArray(payload.knownRuns) ? payload.knownRuns.map((r) => ({ ...r })) : [];
		recordRunsSnapshot(state, payload);
		liveMutatingRuns.clear();
		for (const run of latestSnapshotRuns) {
			const runId = typeof run.runId === "string" ? run.runId.trim() : "";
			if (!runId) continue;
			const role = (typeof run.role === "string" ? run.role : undefined) ?? state.runRoles.get(runId);
			if (!isReadOnlyChildRole(role)) {
				const wtKey = typeof run.cwd === "string" && run.cwd.trim() ? normalizeWorktreeCwd(run.cwd) : "";
				if (wtKey) {
					liveMutatingRuns.set(runId, wtKey);
					markBashSnapshotsForWorktree(wtKey);
				}
			}
		}
	});

	subscribeOrchestrationEvent(pi, ORCHESTRATION_EVENTS.runSettled, (payload) => {
		const runId = typeof payload.runId === "string" ? payload.runId.trim() : "";
		// Ignore replayed settlements for a review run that already completed,
		// before refreshing branch state or touching persisted findings.
		if (runId && hasSettledReviewRun(state, runId)) return;
		if (runId && liveMutatingRuns.has(runId)) {
			markBashSnapshotsForWorktree(liveMutatingRuns.get(runId)!);
			liveMutatingRuns.delete(runId);
		}
		// A reviewer may settle after the user switched branches. Refresh the
		// active change and restore its persisted ledger before recording the
		// review, so the destination branch's earlier blockers cannot be skipped.
		if (lastSessionContext) refreshReviewChangeKey(lastSessionContext);
		const branchEntries = (() => {
			try {
				const branch = lastSessionContext?.sessionManager?.getBranch?.();
				return Array.isArray(branch) ? branch : [];
			} catch {
				return [];
			}
		})();
		const config = effectiveConfig();
		recordChildSettled(state, config, payload, options.getProjectVerificationCommand?.() ?? null, lastCwd, {
			branchEntries,
		});
		persistReviewFindings(lastSessionContext);
	});

	subscribeOrchestrationEvent(pi, ORCHESTRATION_EVENTS.gateDecided, (payload) => {
		if (payload.action === "settle" && payload.verdict.verification?.status === "passed") {
			state.testsVerified = true;
			state.dirtyTestCwds.clear();
		}
	});

	subscribeOrchestrationEvent(pi, ORCHESTRATION_EVENTS.checkRoleEnabled, (payload) => {
		if (!payload || typeof payload !== "object" || typeof payload.role !== "string") return;
		const config = cachedBaseConfig
			? effectiveConfig()
			: applySessionOverrides(
					readDelegationConfig(
						typeof payload.cwd === "string" && payload.cwd.trim() ? payload.cwd : (lastCwd ?? process.cwd()),
						{ trusted: false },
					).config,
				);
		const directBypass = payload.ignoreDirectBypass ? false : state.directBypass;
		const evaluation = evaluateSubagentCall({ ...state, directBypass }, config, { role: payload.role });
		const trimmedRole = payload.role.trim();
		const matchedKey = Object.keys(config.roles).find(
			(name) => name.toLowerCase() === trimmedRole.toLowerCase(),
		);
		const spec = matchedKey ? config.roles[matchedKey] : undefined;
		const enabled = spec ? spec.enabled !== false : false;
		const reason = config.mode === "off" ? undefined : evaluation.reason ?? evaluation.warnings[0];
		payload.result = {
			handled: true,
			allowed: config.mode === "off" ? true : evaluation.allowed,
			mode: config.mode,
			directBypass,
			...(matchedKey ? { canonicalRole: matchedKey } : {}),
			enabled,
			...(reason ? { reason } : {}),
		};
	});

	pi.registerCommand("delegation", {
		description:
			"Inspect or toggle Pragmatic Orchestrator delegation mode or roles (enforce | warn | off | direct | enable <role> | disable <role> | reset | --json)",
		handler: async (args, ctx) => {
			reloadBaseConfig(ctx);
			const trimmed = args.trim();
			const lower = trimmed.toLowerCase();
			if (lower === "direct") {
				pendingDirectTurn = true;
				pi.sendMessage(
					{
						customType: DELEGATION_STATUS_MESSAGE_TYPE,
						content:
							"Direct bypass armed for the next single turn only. It bypasses delegation guardrails for that turn; central authorization, hard protections, execution modes, role/repo/worker ceilings, locked skills, and safety budgets still apply. In Pi interactive, use this command instead of leading !direct, which Pi runs as bash before extension input.",
						display: true,
					},
					{ triggerTurn: false },
				);
				return;
			}
			if ((DELEGATION_MODES as readonly string[]).includes(lower)) {
				sessionModeOverride = lower as DelegationMode;
			}
			syncParentWriteTool(ctx);

			if (trimmed === "--json") {
				const config = effectiveConfig(ctx);
				const gate = evaluateCompletionGate(state, config);
				const snapshot = {
					mode: config.mode,
					sessionModeOverride,
					directNextTurn: pendingDirectTurn,
					sessionRoleEnabledOverrides: Object.fromEntries(sessionRoleEnabledOverrides),
					disabledRoles: Object.entries(config.roles)
						.filter(([, spec]) => spec.enabled === false)
						.map(([name]) => name)
						.sort(),
					state: {
						turnMode: state.turnMode,
						discoveryBudget: state.discoveryBudget,
						discoveryCount: state.discoveryCount,
						discoveryReclassifyRefillUsed: state.discoveryReclassifyRefillUsed,
						directBypass: state.directBypass,
						promptHasModelMention: state.promptHasModelMention,
						editedFilesThisTurn: [...state.editedFilesThisTurn],
						editedLinesThisTurn: state.editedLinesThisTurn,
						softWarnedRules: [...state.softWarnedRules],
						escalationUnlocked: state.escalationUnlocked,
						settleBlocksThisTurn: state.settleBlocksThisTurn,
						viewedFilesCount: state.viewedFiles.size,
						testsRequired: state.testsRequired,
						testsVerified: state.testsVerified,
						reviewRequired: state.reviewRequired,
						reviewVerified: state.reviewVerified,
						dirtyReviewFiles: [...state.dirtyReviewFiles],
						dirtyReviewLines: state.dirtyReviewLines,
						lastReviewInspectionAt: state.lastReviewInspectionAt,
						lastMainReview: state.lastMainReview,
						pendingGates: gate.pending,
					},
					roles: config.roles,
				};
				pi.sendMessage(
					{
						customType: DELEGATION_STATUS_MESSAGE_TYPE,
						content: JSON.stringify(snapshot, null, 2),
						display: true,
					},
					{ triggerTurn: false },
				);
				return;
			}

			if ((DELEGATION_MODES as readonly string[]).includes(lower)) {
				const config = effectiveConfig(ctx);
				pi.sendMessage(
					{
						customType: DELEGATION_STATUS_MESSAGE_TYPE,
						content: `Delegation mode set to "${config.mode}" for this session.`,
						display: true,
					},
					{ triggerTurn: false },
				);
				return;
			}

			const toggleMatch = trimmed.match(/^(enable|disable)(?:\s+(.*))?$/i);
			if (toggleMatch) {
				const action = toggleMatch[1].toLowerCase() as "enable" | "disable";
				const rawRoleName = (toggleMatch[2] ?? "").trim();
				const normalizedRoleName = rawRoleName.toLowerCase();
				const baseRoles = cachedBaseConfig?.roles ?? effectiveConfig(ctx).roles;
				const configuredRoleNames = Object.keys(baseRoles);
				const matchedRoleKey = configuredRoleNames.find((name) => name.toLowerCase() === normalizedRoleName);
				if (!normalizedRoleName || !matchedRoleKey || !Object.hasOwn(baseRoles, matchedRoleKey)) {
					const reason = !rawRoleName
						? `Role name is required for "/delegation ${action} <role>". Configured roles: ${configuredRoleNames.join(", ")}.`
						: `Unknown role "${rawRoleName}". Configured roles: ${configuredRoleNames.join(", ")}.`;
					pi.sendMessage(
						{
							customType: DELEGATION_STATUS_MESSAGE_TYPE,
							content: reason,
							display: true,
						},
						{ triggerTurn: false },
					);
					return;
				}
				const enabled = action === "enable";
				sessionRoleEnabledOverrides.set(matchedRoleKey.toLowerCase(), enabled);
				const config = effectiveConfig(ctx);
				const modeNote = config.mode === "off" ? ' (note: delegation mode is currently "off")' : "";
				const roleLower = matchedRoleKey.toLowerCase();
				const isGateCriticalForMode = config.mode === "enforce" && GATE_CRITICAL_ROLES.has(roleLower);
				let gateWarning = "";
				if (!enabled && isGateCriticalForMode) {
					gateWarning = ` Warning: "${matchedRoleKey}" is a gate-critical role in "${config.mode}" mode; pending completion gates requiring it cannot be delegated while disabled. Re-enable with /delegation enable ${matchedRoleKey} or ask the user to run /gate override <reason> if needed.`;
					ctx.ui?.notify?.(gateWarning.trim(), "warning");
				}
				pi.sendMessage(
					{
						customType: DELEGATION_STATUS_MESSAGE_TYPE,
						content: `Role "${matchedRoleKey}" ${enabled ? "enabled" : "disabled"} for this session${modeNote}.${gateWarning}`,
						display: true,
					},
					{ triggerTurn: false },
				);
				return;
			}

			if (lower === "reset") {
				effectiveConfig(ctx);
				const clearedRoles = [...sessionRoleEnabledOverrides.keys()].sort();
				sessionRoleEnabledOverrides.clear();
				const content =
					clearedRoles.length > 0
						? `Cleared session role overrides (${clearedRoles.join(", ")}); restored disk-config defaults.`
						: "No active session role overrides to clear; disk-config defaults are already in effect.";
				pi.sendMessage(
					{
						customType: DELEGATION_STATUS_MESSAGE_TYPE,
						content,
						display: true,
					},
					{ triggerTurn: false },
				);
				return;
			}

			if (trimmed === "") {
				const config = effectiveConfig(ctx);
				const pendingNote = pendingDirectTurn
					? "\nNext user turn: direct bypass armed (delegation guardrails only; consumed by the next user prompt)."
					: "";
				pi.sendMessage(
					{
						customType: DELEGATION_STATUS_MESSAGE_TYPE,
						content: `${formatDelegationStatus(state, config, { sessionRoleEnabledOverrides })}${pendingNote}`,
						display: true,
					},
					{ triggerTurn: false },
				);
				return;
			}

			pi.sendMessage(
				{
					customType: DELEGATION_STATUS_MESSAGE_TYPE,
					content:
						"Usage: /delegation [enforce | warn | off | direct | enable <role> | disable <role> | reset | --json]",
					display: true,
				},
				{ triggerTurn: false },
			);
		},
	});

	const enforcesCompletionGate = (mode: DelegationMode): boolean => mode === "enforce";

	return {
		registerSettleGate,
		getConfig: (ctx?: ExtensionContext) => effectiveConfig(ctx),
		isEnforcing: () => enforcesCompletionGate(effectiveConfig().mode),
		hasPendingGate: () => {
			const config = effectiveConfig();
			if (!enforcesCompletionGate(config.mode) || state.directBypass) return false;
			if (options.hasSettleOverride?.()) return false;
			if (hasUnaccountedBlockingFindings(state.reviewFindings, state.reviewChangeKey)) return true;
			if (state.settleBlocksThisTurn >= config.settleAttemptCap) return false;
			return evaluateCompletionGate(state, config).satisfiablePending.length > 0;
		},
		hasAnyPendingGate: () => {
			const config = effectiveConfig();
			if (!enforcesCompletionGate(config.mode) || state.directBypass) return false;
			return evaluateCompletionGate(state, config).pending.length > 0;
		},
		isCompletionGateSatisfied: (ctx?: ExtensionContext) => {
			const config = effectiveConfig(ctx);
			if (!enforcesCompletionGate(config.mode) || state.directBypass) return true;
			if (options.hasSettleOverride?.()) return true;
			if (hasUnaccountedBlockingFindings(state.reviewFindings, state.reviewChangeKey)) return false;
			if (state.settleBlocksThisTurn >= config.settleAttemptCap) return true;
			return evaluateCompletionGate(state, config).satisfiablePending.length === 0;
		},
		wasBlocked: (event: object) => blockedToolCallEvents.has(event),
	};
}
