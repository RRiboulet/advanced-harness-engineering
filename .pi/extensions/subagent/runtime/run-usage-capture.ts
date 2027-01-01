// Usage capture for a run from its child transcript.
//
// Honors an injected deterministic capture seam and otherwise reads the child
// session file, excluding inherited lines and remembering a discovered path so
// status and clean can see the transcript before a result reports it.

import { readFile, stat } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

import type { RunRecord } from "../domain/run.ts";
import {
	isCompleteUsage,
	normalizeRunUsage,
	readSessionUsage,
	reconcileUsageSnapshots,
	type RunUsage,
} from "../usage.ts";
import { findChildSessionFile } from "./helpers.ts";

export interface RunUsageCaptureOptions {
	/** Deterministic fault-injection seam for usage capture failures. */
	captureRunUsage?: (run: RunRecord) => Promise<void>;
}

export type RunUsageCapture = (run: RunRecord) => Promise<void>;

// Bounded synchronization for a demonstrated publication race: a completed
// child can report its RPC settlement before its final session write is
// durable. Wait briefly for the transcript to catch up to the RPC-observed
// usage and matching model identity before terminal evidence is published.
// This never calls a model and never invents usage; missing evidence still
// fails closed as unknown while preserving the observed lower bound.
const TRANSCRIPT_DURABILITY_TIMEOUT_MS = 750;
const TRANSCRIPT_POLL_MS = 25;
const MAX_TRANSCRIPT_POLLS = Math.ceil(TRANSCRIPT_DURABILITY_TIMEOUT_MS / TRANSCRIPT_POLL_MS) + 1;
const USAGE_METRICS = ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "cost"] as const;

interface ModelIdentity {
	provider: string;
	model: string;
}

type IdentityState = "matched" | "missing" | "mismatch";

function finiteNonNegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function cleanIdentity(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function metricCovers(expected: number | null | undefined, actual: number | null | undefined): boolean {
	if (!finiteNonNegative(expected)) return true;
	if (!finiteNonNegative(actual)) return false;
	if (expected === 0) return actual >= 0;
	return Math.abs(actual - expected) <= Math.max(1e-9, Math.abs(expected) * 1e-9) || actual >= expected;
}

function transcriptCoversExpectedUsage(
	expected: RunUsage,
	transcript: RunUsage | undefined,
): boolean {
	if (!transcript || !isCompleteUsage(transcript)) return false;
	for (const name of USAGE_METRICS) {
		if (!metricCovers(expected[name], transcript[name])) return false;
	}
	return true;
}

async function transcriptFileExists(sessionFile: string | undefined): Promise<boolean> {
	if (!sessionFile) return false;
	try {
		return (await stat(sessionFile)).isFile();
	} catch {
		return false;
	}
}

async function readTranscriptIdentities(sessionFile: string, fromLine: number): Promise<ModelIdentity[]> {
	let content: string;
	try {
		content = await readFile(sessionFile, "utf8");
	} catch {
		return [];
	}
	const identities: ModelIdentity[] = [];
	const seen = new Set<string>();
	const add = (provider: unknown, model: unknown) => {
		const p = cleanIdentity(provider);
		const m = cleanIdentity(model);
		if (!p || !m) return;
		const key = `${p}\0${m}`;
		if (seen.has(key)) return;
		seen.add(key);
		identities.push({ provider: p, model: m });
	};
	const lines = content.split("\n");
	for (let index = fromLine; index < lines.length; index++) {
		const line = lines[index];
		if (!line.trim()) continue;
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		if (!record || typeof record !== "object") continue;
		const candidate = record as Record<string, unknown>;
		if (candidate.type === "model_change") {
			add(candidate.provider, candidate.modelId ?? candidate.model);
			continue;
		}
		if (candidate.type !== "message" && candidate.type !== "message_end") continue;
		const message = candidate.message;
		if (!message || typeof message !== "object") continue;
		const messageRecord = message as Record<string, unknown>;
		if (messageRecord.role !== "assistant") continue;
		add(
			messageRecord.provider ?? candidate.provider,
			messageRecord.model ?? messageRecord.modelId ?? candidate.model,
		);
	}
	return identities;
}

function expectedRunIdentity(run: RunRecord): ModelIdentity | null {
	const provider = cleanIdentity(run.provider);
	const model = cleanIdentity(run.model);
	return provider && model ? { provider, model } : null;
}

function identityState(identities: ModelIdentity[], expected: ModelIdentity | null): IdentityState {
	if (identities.length === 0) return "missing";
	if (!expected) return "matched";
	return identities.some(
		(identity) => identity.provider === expected.provider && identity.model === expected.model,
	)
		? "matched"
		: "mismatch";
}

function markTerminalUsageUnknown(usage: RunUsage, reason: string): RunUsage {
	const normalized = normalizeRunUsage(usage)!;
	normalized.incomplete = true;
	normalized.warnings = [...new Set([...(normalized.warnings ?? []), `terminal usage unknown: ${reason}`])];
	return normalizeRunUsage(normalized)!;
}

export function createRunUsageCapture(options: RunUsageCaptureOptions = {}): RunUsageCapture {
	const durabilityAttempted = new WeakSet<RunRecord>();
	return async (run) => {
		if (options.captureRunUsage) {
			await options.captureRunUsage(run);
			return;
		}
		const sessionFile = await findChildSessionFile(run);
		const fromLine = Math.max(0, Math.floor(run.usageFromLine ?? 0));
		let transcriptUsage = await readSessionUsage(sessionFile, { fromLine });
		const expected = normalizeRunUsage(run.usage);
		const requiresCorroboration = isCompleteUsage(expected);
		let corroborated = !requiresCorroboration;
		let failureReason: string | undefined;

		if (requiresCorroboration && expected) {
			const fileExists = await transcriptFileExists(sessionFile);
			const expectedIdentity = expectedRunIdentity(run);
			let identities = fileExists && sessionFile ? await readTranscriptIdentities(sessionFile, fromLine) : [];
			const evaluate = () => {
				const usageReady = transcriptCoversExpectedUsage(expected, transcriptUsage);
				const identity = identityState(identities, expectedIdentity);
				return { usageReady, identity, ok: usageReady && identity === "matched" };
			};
			let state = evaluate();
			if (state.ok) {
				corroborated = true;
			} else {
				// Only synchronize when this run's durable identity is already present
				// and only its observed usage is still missing/lagging. Missing files,
				// absent/mismatched identities and unreadable bogus sessions fail closed
				// immediately instead of polling.
				const publicationRaceEvidence =
					Boolean(sessionFile) &&
					fileExists &&
					state.identity === "matched" &&
					!state.usageReady;
				const mayWait =
					publicationRaceEvidence &&
					!durabilityAttempted.has(run) &&
					run.status !== "interrupted" &&
					run.status !== "cancelled" &&
					run.status !== "failed";
				if (mayWait && sessionFile) {
					durabilityAttempted.add(run);
					const deadline = performance.now() + TRANSCRIPT_DURABILITY_TIMEOUT_MS;
					for (let attempt = 0; attempt < MAX_TRANSCRIPT_POLLS; attempt++) {
						if (state.ok) break;
						if (attempt === MAX_TRANSCRIPT_POLLS - 1) break;
						if (performance.now() >= deadline) break;
						await delay(TRANSCRIPT_POLL_MS);
						transcriptUsage = await readSessionUsage(sessionFile, { fromLine });
						identities = await readTranscriptIdentities(sessionFile, fromLine);
						state = evaluate();
					}
					corroborated = state.ok;
					if (!corroborated) {
						failureReason =
							state.identity === "mismatch"
								? "worker-transcript-identity-mismatch"
								: !state.usageReady
									? "worker-transcript-usage-timeout"
									: "worker-transcript-identity-missing";
					}
				} else if (!corroborated) {
					failureReason = !fileExists
						? "worker-transcript-missing"
						: state.identity === "mismatch"
							? "worker-transcript-identity-mismatch"
							: state.identity === "missing"
								? "worker-transcript-identity-missing"
								: "worker-transcript-usage-missing";
				}
			}
		}

		const reconciled = reconcileUsageSnapshots(run.usage, transcriptUsage);
		if (requiresCorroboration && !corroborated && expected) {
			run.usage = markTerminalUsageUnknown(
				reconciled ?? expected,
				failureReason ?? "worker-transcript-unverified",
			);
		} else {
			run.usage = reconciled;
		}
		// Remember a discovered path: it makes the child session visible to
		// subagent_status and subagent_clean, which otherwise would not know one
		// exists until the run reported a result.
		if (sessionFile) run.sessionFile = sessionFile;
	};
}
