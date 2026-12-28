import { existsSync } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

import { redactSecrets } from "../orchestrator/events.ts";
import type { RpcStreamEvent } from "./contracts/rpc.ts";
import type { RunUsage } from "./usage.ts";

export interface InspectorRunView {
	id: string;
	role?: string;
	model?: string;
	provider?: string;
	status: string;
	task: string;
	createdAt: number;
	startedAt?: number;
	finishedAt?: number;
	runDir: string;
	sessionFile?: string;
	output?: string;
	error?: string;
	report?: unknown;
	usage?: RunUsage;
	activity?: { phase?: string; toolName?: string; scope?: string };
}

export interface AttachCliOptions {
	agentDir?: string;
	stdout?: (chunk: string) => void;
	stderr?: (chunk: string) => void;
	signal?: AbortSignal;
	pollIntervalMs?: number;
}

const STREAM_FILE_NAME = "stream.jsonl";
const MAX_TRANSCRIPT_LINES = 5000;
const MAX_TRANSCRIPT_ENTRIES = 2000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX_PREFIX_RE = /^[0-9a-f-]{4,36}$/i;
export const LIVE_STATUSES = new Set(["queued", "starting", "running", "interrupted"]);

export type TranscriptEntry =
	| { kind: "turn"; turn: number }
	| { kind: "user"; text: string; isSteer?: boolean }
	| { kind: "thinking"; text: string; streaming?: boolean }
	| { kind: "assistant"; text: string; streaming?: boolean }
	| {
			kind: "tool";
			callId?: string;
			toolName: string;
			argsSummary: string;
			status: "running" | "ok" | "error";
			startedAt?: number;
			partialOutput?: string;
			totalPartialLines?: number;
			output?: string;
			totalOutputLines?: number;
	  }
	| { kind: "ui"; method: string; title: string }
	| { kind: "system"; text: string; tone?: "muted" | "success" | "warning" | "error" };

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractTextFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!isRecord(block)) continue;
		if (block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		} else if (block.type === "thinking" && typeof block.thinking === "string") {
			parts.push(`[thought] ${block.thinking}`);
		}
	}
	return parts.join("\n");
}

function summarizeArgs(args: unknown): string {
	if (!isRecord(args)) return "";
	for (const key of ["command", "path", "query", "pattern", "task"]) {
		const val = args[key];
		if (typeof val === "string" && val.trim()) {
			const oneLine = val.replace(/\s+/g, " ").trim();
			return oneLine.length > 80 ? `${oneLine.slice(0, 77)}...` : oneLine;
		}
	}
	const keys = Object.keys(args);
	return keys.length > 0 ? keys.slice(0, 3).join(", ") : "";
}

function sanitizeText(text: string): string {
	return redactSecrets(text);
}

/** Sanitize an accumulated streaming buffer, including partial credential tokens. */
function sanitizeStreamingText(text: string): string {
	const redacted = redactSecrets(text);
	return redacted
		.replace(
			/\b(?:sk-[A-Za-z0-9_-]*|gh[pousr]_[A-Za-z0-9]*|github_pat_[A-Za-z0-9_]*|AKIA[0-9A-Z]*|xox[baprs]-[A-Za-z0-9-]*|Bearer\s+[A-Za-z0-9._~+/=-]+|Basic\s+[A-Za-z0-9+/=]+)/giu,
			(match) => {
				if (/^bearer\s/iu.test(match)) return "Bearer [redacted]";
				if (/^basic\s/iu.test(match)) return "Basic [redacted]";
				return "[redacted]";
			},
		)
		.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@]*:[^\s/@]*/gu, "$1[redacted]");
}

function dedupeLines(lines: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const line of lines) {
		if (seen.has(line)) continue;
		seen.add(line);
		out.push(line);
	}
	return out;
}

export class TranscriptAccumulator {
	readonly lines: string[] = [];
	private readonly entries: TranscriptEntry[] = [];
	private turnCount = 0;
	private lastSeq = 0;
	private streamingThinking = "";
	private streamingThinkingIndex: number | null = null;
	private streamingThinkingEntryIndex: number | null = null;
	private streamingText = "";
	private streamingTextIndex: number | null = null;
	private streamingTextEntryIndex: number | null = null;
	private capturePushed: string[] | null = null;
	private captureChanged: string[] | null = null;

	private trimToCap(): void {
		const overflow = this.lines.length - MAX_TRANSCRIPT_LINES;
		if (overflow <= 0) return;
		this.lines.splice(0, overflow);
		if (this.streamingThinkingIndex !== null) {
			this.streamingThinkingIndex -= overflow;
			if (this.streamingThinkingIndex < 0) this.streamingThinkingIndex = null;
		}
		if (this.streamingTextIndex !== null) {
			this.streamingTextIndex -= overflow;
			if (this.streamingTextIndex < 0) this.streamingTextIndex = null;
		}
	}

	private trimEntriesToCap(): void {
		const overflow = this.entries.length - MAX_TRANSCRIPT_ENTRIES;
		if (overflow <= 0) return;
		this.entries.splice(0, overflow);
		if (this.streamingThinkingEntryIndex !== null) {
			this.streamingThinkingEntryIndex -= overflow;
			if (this.streamingThinkingEntryIndex < 0) this.streamingThinkingEntryIndex = null;
		}
		if (this.streamingTextEntryIndex !== null) {
			this.streamingTextEntryIndex -= overflow;
			if (this.streamingTextEntryIndex < 0) this.streamingTextEntryIndex = null;
		}
	}

	private pushLine(line: string): void {
		this.lines.push(line);
		this.capturePushed?.push(line);
		this.captureChanged?.push(line);
		this.trimToCap();
	}

	private pushEntry(entry: TranscriptEntry): number {
		this.entries.push(entry);
		this.trimEntriesToCap();
		return this.entries.length - 1;
	}

	private setEntry(index: number | null, entry: TranscriptEntry): number {
		if (index !== null && index >= 0 && index < this.entries.length) {
			this.entries[index] = entry;
			return index;
		}
		return this.pushEntry(entry);
	}

	private findRunningToolEntry(callId?: string, toolName?: string): Extract<TranscriptEntry, { kind: "tool" }> | undefined {
		if (callId) {
			for (let i = this.entries.length - 1; i >= 0; i--) {
				const entry = this.entries[i]!;
				if (entry.kind === "tool" && entry.status === "running" && entry.callId === callId) {
					return entry;
				}
			}
			for (let i = this.entries.length - 1; i >= 0; i--) {
				const entry = this.entries[i]!;
				if (
					entry.kind === "tool" &&
					entry.status === "running" &&
					entry.callId === undefined &&
					(!toolName || entry.toolName === toolName)
				) {
					return entry;
				}
			}
			return undefined;
		}
		for (let i = this.entries.length - 1; i >= 0; i--) {
			const entry = this.entries[i]!;
			if (entry.kind === "tool" && entry.status === "running" && (!toolName || entry.toolName === toolName)) {
				return entry;
			}
		}
		return undefined;
	}

	private flushStreamingIndices(): void {
		if (this.streamingThinkingEntryIndex !== null) {
			const entry = this.entries[this.streamingThinkingEntryIndex];
			if (entry && entry.kind === "thinking") entry.streaming = false;
		}
		if (this.streamingTextEntryIndex !== null) {
			const entry = this.entries[this.streamingTextEntryIndex];
			if (entry && entry.kind === "assistant") entry.streaming = false;
		}
		if (this.streamingThinkingIndex !== null) {
			const line = this.lines[this.streamingThinkingIndex];
			if (line !== undefined) this.captureChanged?.push(line);
		}
		if (this.streamingTextIndex !== null) {
			const line = this.lines[this.streamingTextIndex];
			if (line !== undefined) this.captureChanged?.push(line);
		}
		this.streamingThinking = "";
		this.streamingThinkingIndex = null;
		this.streamingThinkingEntryIndex = null;
		this.streamingText = "";
		this.streamingTextIndex = null;
		this.streamingTextEntryIndex = null;
	}

	private setLine(index: number | null, text: string): number {
		if (index !== null && index >= 0 && index < this.lines.length) {
			this.lines[index] = text;
			this.captureChanged?.push(text);
			return index;
		}
		this.pushLine(text);
		return this.lines.length - 1;
	}

	/** Push a plain informational line (e.g. local steer echo). */
	pushNote(line: string): void {
		this.flushStreamingIndices();
		const safeLine = sanitizeText(line);
		this.pushLine(safeLine);
		if (safeLine.startsWith("[steer] ")) {
			this.pushEntry({ kind: "user", text: safeLine.slice("[steer] ".length), isSteer: true });
		} else if (safeLine.startsWith("[error] ")) {
			this.pushEntry({ kind: "system", text: safeLine.slice("[error] ".length), tone: "error" });
		} else {
			this.pushEntry({ kind: "system", text: safeLine, tone: "muted" });
		}
	}

	/** Return structured transcript entries for rich TUI rendering. */
	getEntries(): readonly TranscriptEntry[] {
		return this.entries;
	}

	/** Apply one RPC stream record and return newly appended and touched lines (even when at cap). */
	applyRecordWithLines(record: Record<string, unknown>): {
		changed: boolean;
		pushedLines: string[];
		changedLines: string[];
	} {
		this.capturePushed = [];
		this.captureChanged = [];
		try {
			const changed = this.applyRecord(record);
			return { changed, pushedLines: this.capturePushed, changedLines: dedupeLines(this.captureChanged) };
		} finally {
			this.capturePushed = null;
			this.captureChanged = null;
		}
	}

	/** Apply one RPC stream record and return true if visible transcript changed. */
	applyRecord(record: Record<string, unknown> | RpcStreamEvent): boolean {
		const rec = record as Record<string, unknown>;
		const type = typeof rec.type === "string" ? rec.type.trim() : "";
		if (!type) return false;
		if (rec.seq !== undefined) {
			if (typeof rec.seq !== "number" || !Number.isFinite(rec.seq) || rec.seq <= 0) return false;
			if (rec.seq <= this.lastSeq) return false;
			this.lastSeq = rec.seq;
		}

		if (type === "agent_start") {
			this.pushLine("[agent] started");
			this.pushEntry({ kind: "system", text: "Agent started", tone: "muted" });
			return true;
		}

		if (type === "turn_start") {
			this.flushStreamingIndices();
			this.turnCount += 1;
			this.pushLine(`--- turn ${this.turnCount} ---`);
			this.pushEntry({ kind: "turn", turn: this.turnCount });
			return true;
		}

		if (type === "message_update") {
			const ev = isRecord(rec.assistantMessageEvent) ? rec.assistantMessageEvent : undefined;
			if (!ev) return false;
			const evType = typeof ev.type === "string" ? ev.type : "";
			const delta = typeof ev.delta === "string" ? ev.delta : "";
			if (evType === "thinking_delta" && delta) {
				this.streamingThinking += delta;
				const safeText = sanitizeStreamingText(this.streamingThinking);
				this.streamingThinkingIndex = this.setLine(
					this.streamingThinkingIndex,
					`[thought] ${safeText}`,
				);
				this.streamingThinkingEntryIndex = this.setEntry(this.streamingThinkingEntryIndex, {
					kind: "thinking",
					text: safeText,
					streaming: true,
				});
				return true;
			}
			if (evType === "text_delta" && delta) {
				this.streamingText += delta;
				const safeText = sanitizeStreamingText(this.streamingText);
				this.streamingTextIndex = this.setLine(this.streamingTextIndex, safeText);
				this.streamingTextEntryIndex = this.setEntry(this.streamingTextEntryIndex, {
					kind: "assistant",
					text: safeText,
					streaming: true,
				});
				return true;
			}
			return false;
		}

		if (type === "message_end") {
			const msg = isRecord(rec.message) ? rec.message : undefined;
			if (!msg) return false;
			const role = typeof msg.role === "string" ? msg.role : "";
			if (role === "assistant") {
				const content = Array.isArray(msg.content) ? msg.content : [];
				const thoughts: string[] = [];
				const texts: string[] = [];
				for (const block of content) {
					if (!isRecord(block)) continue;
					if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
						thoughts.push(block.thinking.trim());
					} else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
						texts.push(block.text.trim());
					}
				}
				let changed = false;
				if (thoughts.length > 0) {
					const thoughtText = sanitizeText(thoughts.join("\n"));
					this.setLine(this.streamingThinkingIndex, `[thought] ${thoughtText}`);
					this.streamingThinkingEntryIndex = this.setEntry(this.streamingThinkingEntryIndex, {
						kind: "thinking",
						text: thoughtText,
						streaming: false,
					});
					changed = true;
				}
				if (texts.length > 0) {
					const bodyText = sanitizeText(texts.join("\n"));
					this.setLine(this.streamingTextIndex, bodyText);
					this.streamingTextEntryIndex = this.setEntry(this.streamingTextEntryIndex, {
						kind: "assistant",
						text: bodyText,
						streaming: false,
					});
					changed = true;
				}
				this.flushStreamingIndices();
				return changed;
			}
			if (role === "user") {
				const text = sanitizeText(extractTextFromContent(msg.content).trim());
				if (text) {
					this.flushStreamingIndices();
					this.pushLine(`[user] ${text}`);
					this.pushEntry({ kind: "user", text });
					return true;
				}
			}
			return false;
		}

		if (type === "tool_execution_start") {
			this.flushStreamingIndices();
			const callId = typeof rec.toolCallId === "string" ? rec.toolCallId : undefined;
			const toolName = sanitizeText(typeof rec.toolName === "string" ? rec.toolName : "tool");
			const summary = sanitizeText(summarizeArgs(rec.args));
			this.pushLine(summary ? `[tool] ${toolName}(${summary})` : `[tool] ${toolName}`);
			this.pushEntry({
				kind: "tool",
				callId,
				toolName,
				argsSummary: summary,
				status: "running",
				startedAt: typeof rec.ts === "number" ? rec.ts : Date.now(),
			});
			return true;
		}

		if (type === "tool_execution_update") {
			const callId = typeof rec.toolCallId === "string" ? rec.toolCallId : undefined;
			const toolName = typeof rec.toolName === "string" ? sanitizeText(rec.toolName) : undefined;
			const partial = isRecord(rec.partialResult) ? rec.partialResult : undefined;
			const text = partial ? sanitizeText(extractTextFromContent(partial.content).trim()) : "";
			if (text) {
				const rawLines = text.split("\n");
				const tail = rawLines.slice(-5).join("\n");
				this.pushLine(`  ${tail}`);
				const runningEntry = this.findRunningToolEntry(callId, toolName) ?? (callId ? undefined : this.findRunningToolEntry());
				if (runningEntry) {
					runningEntry.partialOutput = rawLines.slice(-24).join("\n");
					runningEntry.totalPartialLines = rawLines.length;
				}
				return true;
			}
			return false;
		}

		if (type === "tool_execution_end") {
			const callId = typeof rec.toolCallId === "string" ? rec.toolCallId : undefined;
			const toolName = sanitizeText(typeof rec.toolName === "string" ? rec.toolName : "tool");
			const isError = Boolean(rec.isError);
			const resultObj = isRecord(rec.result) ? rec.result : undefined;
			const outputText = resultObj ? sanitizeText(extractTextFromContent(resultObj.content).trim()) : "";
			const header = isError ? `[tool error] ${toolName}` : `[tool ok] ${toolName}`;
			const rawLines = outputText ? outputText.split("\n") : [];
			if (outputText) {
				const clipped = rawLines.slice(0, 12);
				this.pushLine(header);
				for (const l of clipped) this.pushLine(`  ${l}`);
				if (rawLines.length > 12) this.pushLine("  … (truncated)");
			} else {
				this.pushLine(header);
			}
			const storedOutput = rawLines.length > 500 ? rawLines.slice(0, 500).join("\n") : outputText || undefined;
			const runningEntry = this.findRunningToolEntry(callId, toolName);
			if (runningEntry) {
				runningEntry.status = isError ? "error" : "ok";
				runningEntry.output = storedOutput;
				runningEntry.totalOutputLines = rawLines.length;
				runningEntry.partialOutput = undefined;
				runningEntry.totalPartialLines = undefined;
			} else {
				this.pushEntry({
					kind: "tool",
					callId,
					toolName,
					argsSummary: "",
					status: isError ? "error" : "ok",
					output: storedOutput,
					totalOutputLines: rawLines.length,
				});
			}
			return true;
		}

		if (type === "extension_ui_request") {
			const method = sanitizeText(typeof rec.method === "string" ? rec.method : "ui");
			const title = sanitizeText(
				typeof rec.title === "string" ? rec.title : typeof rec.message === "string" ? rec.message : "",
			);
			this.pushLine(title ? `[ui:${method}] ${title}` : `[ui:${method}]`);
			this.pushEntry({ kind: "ui", method, title });
			return true;
		}

		if (type === "agent_settled") {
			this.flushStreamingIndices();
			const aborted = Boolean(rec.aborted);
			this.pushLine(aborted ? "[settled] aborted" : "[settled] done");
			this.pushEntry({
				kind: "system",
				text: aborted ? "Agent settled (aborted)" : "Agent settled (done)",
				tone: aborted ? "warning" : "success",
			});
			return true;
		}

		return false;
	}

	/** Render all logical entries into flat lines for display. */
	getFlatLines(): string[] {
		const out: string[] = [];
		for (const entry of this.lines) {
			const split = entry.split("\n");
			for (const s of split) out.push(s);
		}
		return out;
	}
}

async function readFileIfExists(filePath: string): Promise<string | null> {
	try {
		return await readFile(filePath, "utf8");
	} catch {
		return null;
	}
}

export async function loadInitialTranscript(
	run: InspectorRunView,
	accumulator: TranscriptAccumulator,
): Promise<void> {
	const streamPath = path.join(run.runDir, STREAM_FILE_NAME);
	const streamRaw = await readFileIfExists(streamPath);
	let loadedAny = false;
	if (streamRaw) {
		for (const line of streamRaw.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				const parsed = JSON.parse(trimmed);
				if (isRecord(parsed) && accumulator.applyRecord(parsed)) {
					loadedAny = true;
				}
			} catch {
				// ignore malformed line
			}
		}
	}

	if (!loadedAny && run.sessionFile) {
		const sessionRaw = await readFileIfExists(run.sessionFile);
		if (sessionRaw) {
			for (const line of sessionRaw.split("\n")) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				try {
					const entry = JSON.parse(trimmed);
					if (isRecord(entry) && entry.type === "message" && isRecord(entry.message)) {
						if (accumulator.applyRecord({ type: "message_end", message: entry.message })) {
							loadedAny = true;
						}
					}
				} catch {
					// ignore malformed line
				}
			}
		}
	}

	if (!loadedAny) {
		if (run.output?.trim()) {
			accumulator.pushNote(run.output.trim());
			loadedAny = true;
		}
		if (run.error?.trim()) {
			accumulator.pushNote(`[error] ${run.error.trim()}`);
			loadedAny = true;
		}
	}

	if (!loadedAny) {
		accumulator.pushNote(
			LIVE_STATUSES.has(run.status)
				? "Waiting for child RPC output..."
				: "(No transcript output recorded for this run.)",
		);
	}
}

interface DiscoveredRun {
	runId: string;
	runDir: string;
	runsJsonPath: string;
	record?: InspectorRunView;
}

async function discoverRuns(agentDir: string): Promise<DiscoveredRun[]> {
	const roots = [path.join(agentDir, "subagents"), path.join(agentDir, "tmux-subagents")];
	const results = new Map<string, DiscoveredRun>();

	for (const root of roots) {
		if (!existsSync(root)) continue;

		let sessionEntries: string[];
		try {
			sessionEntries = await readdir(root);
		} catch {
			continue;
		}

		for (const sessionName of sessionEntries) {
			const sessionDir = path.join(root, sessionName);
			const runsJsonPath = path.join(sessionDir, "runs.json");
			const runsRaw = await readFileIfExists(runsJsonPath);
			if (runsRaw) {
				try {
					const parsed = JSON.parse(runsRaw);
					if (Array.isArray(parsed)) {
						for (const item of parsed) {
							if (isRecord(item) && typeof item.id === "string" && !results.has(item.id)) {
								const runDir = typeof item.runDir === "string" ? item.runDir : path.join(sessionDir, item.id);
								results.set(item.id, {
									runId: item.id,
									runDir,
									runsJsonPath,
									record: item as unknown as InspectorRunView,
								});
							}
						}
					}
				} catch {
					// ignore invalid runs.json
				}
			}

			try {
				const children = await readdir(sessionDir);
				for (const child of children) {
					if (!UUID_RE.test(child)) continue;
					if (results.has(child)) continue;
					const runDir = path.join(sessionDir, child);
					if (existsSync(path.join(runDir, STREAM_FILE_NAME))) {
						results.set(child, { runId: child, runDir, runsJsonPath });
					}
				}
			} catch {
				// ignore
			}
		}
	}

	return [...results.values()];
}

function formatCliRecord(record: Record<string, unknown>, acc: TranscriptAccumulator): { inline?: string; lines?: string[] } {
	const { changed, pushedLines, changedLines } = acc.applyRecordWithLines(record);
	if (!changed) return {};
	if (record.type === "message_update" && isRecord(record.assistantMessageEvent)) {
		const ev = record.assistantMessageEvent;
		if (typeof ev.type === "string" && ev.type.endsWith("_delta")) {
			// Hold raw incremental fragments; the sanitized message_end or flush is emitted instead.
			return {};
		}
	}
	const lines = dedupeLines([...changedLines, ...pushedLines]);
	return lines.length > 0 ? { lines } : {};
}

export async function runAttachSubagentCli(
	rawTarget: string,
	options: AttachCliOptions = {},
): Promise<number> {
	const target = rawTarget.trim();
	const stdout = options.stdout ?? ((s: string) => process.stdout.write(s));
	const stderr = options.stderr ?? ((s: string) => process.stderr.write(s));
	const agentDir = options.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? path.join(process.env.HOME ?? "", ".pi", "agent");

	if (!target) {
		stderr("Error: --attach-subagent requires a subagent run id.\n");
		return 2;
	}
	if (!UUID_RE.test(target) && !HEX_PREFIX_RE.test(target)) {
		stderr(`Error: invalid subagent session id: ${target}\n`);
		return 2;
	}

	const allRuns = await discoverRuns(agentDir);
	const matches = allRuns.filter((r) => r.runId.toLowerCase() === target.toLowerCase() || r.runId.toLowerCase().startsWith(target.toLowerCase()));
	if (matches.length === 0) {
		stderr(`Error: subagent run not found: ${target}\n`);
		return 1;
	}
	if (matches.length > 1) {
		stderr(`Error: ambiguous subagent run prefix '${target}' (${matches.map((m) => m.runId.slice(0, 8)).join(", ")}).\n`);
		return 2;
	}

	const match = matches[0]!;
	const streamPath = path.join(match.runDir, STREAM_FILE_NAME);
	const acc = new TranscriptAccumulator();
	let sawSettled = false;

	const isSettledRecord = (rec: Record<string, unknown>): boolean => rec.type === "agent_settled";

	const readCurrentRecord = async (): Promise<InspectorRunView | undefined> => {
		const raw = await readFileIfExists(match.runsJsonPath);
		if (!raw) return match.record;
		try {
			const parsed = JSON.parse(raw);
			if (Array.isArray(parsed)) {
				const found = parsed.find((r) => isRecord(r) && r.id === match.runId);
				if (found) return found as InspectorRunView;
			}
		} catch {
			// ignore
		}
		return match.record;
	};

	const current = await readCurrentRecord();
	const status = current?.status ?? "unknown";
	const alreadySettled = Boolean(current && !LIVE_STATUSES.has(status));

	stdout(`=== Subagent ${match.runId} (${current?.role ?? "worker"}, ${status}) ===\n`);

	if (alreadySettled) {
		if (current) await loadInitialTranscript(current, acc);
		for (const line of acc.getFlatLines()) {
			stdout(`${line}\n`);
		}
		if (current?.sessionFile) {
			stdout(`\nResume or inspect session: pi --session '${current.sessionFile}'\n`);
		}
		return 0;
	}

	let offset = 0;
	let partial = "";
	const decoder = new StringDecoder("utf8");
	let inlineStreaming = false;

	const emitParsedRecord = (parsed: Record<string, unknown>): void => {
		if (isSettledRecord(parsed)) sawSettled = true;
		const emitted = formatCliRecord(parsed, acc);
		if (emitted.inline !== undefined) {
			stdout(emitted.inline);
			inlineStreaming = true;
			return;
		}
		if (emitted.lines && emitted.lines.length > 0) {
			if (inlineStreaming) {
				stdout("\n");
				inlineStreaming = false;
			}
			for (const chunk of emitted.lines) {
				stdout(chunk.endsWith("\n") ? chunk : `${chunk}\n`);
			}
		} else if (parsed.type === "message_end" && inlineStreaming) {
			stdout("\n");
			inlineStreaming = false;
		}
	};

	const drainStream = async (): Promise<void> => {
		if (!existsSync(streamPath)) return;
		const st = await stat(streamPath).catch(() => null);
		if (!st || st.size <= offset) return;
		const fh = await open(streamPath, "r");
		try {
			const len = st.size - offset;
			const buf = Buffer.alloc(len);
			const { bytesRead } = await fh.read(buf, 0, len, offset);
			if (bytesRead <= 0) return;
			offset += bytesRead;
			partial += decoder.write(buf.subarray(0, bytesRead));
			while (true) {
				const nl = partial.indexOf("\n");
				if (nl === -1) break;
				let line = partial.slice(0, nl);
				partial = partial.slice(nl + 1);
				if (line.endsWith("\r")) line = line.slice(0, -1);
				if (!line.trim()) continue;
				try {
					const parsed = JSON.parse(line);
					if (!isRecord(parsed)) continue;
					emitParsedRecord(parsed);
				} catch {
					// ignore malformed line
				}
			}
		} finally {
			await fh.close();
		}
	};

	await drainStream();
	if (sawSettled) {
		const finalRun = await readCurrentRecord();
		if (finalRun?.sessionFile) {
			stdout(`\nResume or inspect session: pi --session '${finalRun.sessionFile}'\n`);
		}
		return 0;
	}

	const pollMs = options.pollIntervalMs ?? 100;
	while (!options.signal?.aborted) {
		await new Promise((resolve) => setTimeout(resolve, pollMs));
		await drainStream();
		if (sawSettled) break;
		const rec = await readCurrentRecord();
		if (rec && !LIVE_STATUSES.has(rec.status)) {
			await drainStream();
			break;
		}
	}

	const finalRun = await readCurrentRecord();
	if (finalRun?.sessionFile) {
		stdout(`\nResume or inspect session: pi --session '${finalRun.sessionFile}'\n`);
	}
	return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const target = process.argv[2] ?? "";
	runAttachSubagentCli(target).then(
		(code) => process.exit(code),
		(error) => {
			console.error(`Error attaching to subagent: ${error instanceof Error ? error.message : String(error)}`);
			process.exit(1);
		},
	);
}
