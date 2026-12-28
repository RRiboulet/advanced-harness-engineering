// The child's final report: the structured envelope it ends with, and the
// standalone artifact the parent writes beside the run's transcript.
//
// Why this exists. `result.json` carries a child's *final text*, and the parent
// truncates that text with pi's tool-output bounds into `RunRecord.output`. A
// human who wants the rest has to open the child's session JSONL, which is a
// versioned internal format rather than a contract. The report artifact is the
// contract: the complete final text, in its own file, readable without parsing a
// transcript. The bounded copy is duplicated into the run record on purpose —
// a consumer that reads only `subagent_status`/`runs.json` still works, and a
// consumer that wants everything reads one file.
//
// The envelope is a fenced block tagged `subagent-report`, so it can be found
// in ordinary prose without guessing which JSON block was meant:
//
//     ```subagent-report
//     {"version":1,"status":"ok","summary":"...","files":["..."],"commands":["..."],"unresolved":["..."]}
//     ```
//
// Versioning, and what an older peer sees. The envelope carries its own
// `version`, independent of `CHILD_RESULT_VERSION` in result.ts, because this
// contract can evolve without changing the result file's shape:
//   - A parent that predates the artifact simply ignores the extra optional
//     `report` field in `result.json` (the result validator gates on shape, not
//     version) and keeps using `output` as it always did.
//   - A child that predates this contract writes no `report` field and no
//     envelope; the new parent degrades to the child's plain final text and
//     says so in `RunReport.degradation`. That is a normal outcome, not an
//     error: children may run another branch's build.
//   - A newer child with a compatible shape is accepted and `skew` records the
//     version difference. A newer *incompatible* shape is reported as skew too,
//     but as a degradation — a run never fails because its report is unusable.
//
// The reader follows result.ts's convention: the shape is the gate, the version
// is advisory and is quoted when it explains a rejection. No branch here throws
// on a child's bytes.
//
// Bounded reads. `readReportHead` reads at most one truncation window from the
// artifact and stats the file for its full size, so a 100 MB report cannot be
// loaded into the parent's run index. The head is bounded with pi's own
// `truncateHead`/`DEFAULT_MAX_*` — no new limits are invented here.

import { randomUUID } from "node:crypto";
import { open, rename, rm, stat, writeFile } from "node:fs/promises";

import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from "@earendil-works/pi-coding-agent";
import { normalizeReviewFindingId, redactSecrets } from "../orchestrator/events.ts";
import { sanitizeWorkerContext, type WorkerBrief } from "./worker-brief.ts";

function sanitizePlainReportText(value: string): string {
	const sanitized = sanitizeWorkerContext(value);
	return typeof sanitized === "string" ? sanitized : redactSecrets(value);
}

function sanitizeReportText(value: string): string {
	return sanitizeReportTextPreservingFindings(value, sanitizePlainReportText);
}

/** The report contract version this build understands. */
export const CHILD_REPORT_VERSION = 1;

/** The fence tag that identifies the machine-readable envelope. */
export const REPORT_FENCE = "subagent-report";

/** The standalone artifact, beside `result.json` in the run directory. */
export const REPORT_FILE_NAME = "report.md";

export type ReportStatus = "ok" | "blocked" | "failed";

/** The envelope a child ends its final message with. */
export interface ChildReport {
	version: number;
	status: ReportStatus;
	summary: string;
	files?: string[];
	commands?: string[];
	unresolved?: string[];
	findings?: unknown[];
	revision?: string;
}

/**
 * A parsed or rejected envelope.
 *
 * `missing` means there was no block at all; `malformed` means a block or a
 * value was there and unusable; `skew` means the version differs and the shape
 * cannot be read by this build. `ok` with `skew` is the third case: a different
 * version whose shape this build understands.
 */
export type ChildReportValidation =
	| {
			ok: true;
			report: ChildReport;
			skew?: { writer: number; reader: number };
			/** A non-blocking structured field was clipped while parsing. */
			truncated?: boolean;
	  }
	| { ok: false; reason: "missing" | "malformed" | "skew"; error: string };

/** What the parent keeps of a report's own fields, after bounding. */
export interface BoundedReport {
	status: ReportStatus;
	summary: string;
	files?: string[];
	commands?: string[];
	unresolved?: string[];
	findings?: unknown[];
	revision?: string;
	/** Some field was clipped to the truncation window. */
	truncated: boolean;
}

/** A bounded head read from an artifact, plus the artifact's full size. */
export interface ReportHead {
	head: string;
	bytes: number;
	truncated: boolean;
}

/**
 * The report as it appears in a `RunRecord` / `runs.json`.
 *
 * `artifactPath` and `artifactBytes` are the pointer a consumer follows;
 * `head` is the bounded copy it can use without following it. The envelope
 * fields are present only when a report parsed, so their absence is the signal
 * that `degradation` applies.
 */
export interface RunReport extends Partial<BoundedReport> {
	artifactPath: string;
	artifactBytes: number;
	head: string;
	truncated: boolean;
	version?: number;
	degradation?: string;
	skew?: { writer: number; reader: number };
}

const REPORT_STATUSES: ReadonlySet<string> = new Set<ReportStatus>(["ok", "blocked", "failed"]);

/** Bounds for untrusted structured finding data in the run record. */
export const MAX_REPORT_FINDINGS = 64;
const MAX_FINDING_DEPTH = 20;
const MAX_FINDING_ARRAY_ITEMS = 64;
const MAX_FINDING_OBJECT_KEYS = 64;
const MAX_DROPPED_FINDINGS_CHECK = 4096;
const MAX_FINDINGS_BYTES = DEFAULT_MAX_BYTES;

function utf8Prefix(value: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	const buffer = Buffer.from(value, "utf8");
	if (buffer.length <= maxBytes) return value;
	let end = maxBytes;
	while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end -= 1;
	return buffer.subarray(0, end).toString("utf8");
}

/** Sanitize and clip one report string to pi's truncation window. */
function boundReportText(value: string): { content: string; truncated: boolean } {
	const sanitized = sanitizeReportText(value);
	const bounded = truncateHead(sanitized, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
	if (!bounded.truncated) return { content: bounded.content, truncated: false };
	// truncateHead returns an empty head when the first line alone exceeds the
	// byte cap. Keep a UTF-8-safe prefix instead of discarding the whole field.
	if (bounded.content.length > 0) return { content: bounded.content, truncated: true };
	return { content: utf8Prefix(sanitized, DEFAULT_MAX_BYTES), truncated: true };
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/** Preserve distinct, secret-free finding identities before string redaction. */
function canonicalizeFindingIds(entries: unknown[]): unknown[] {
	let changed = false;
	const next = entries.map((entry) => {
		if (!isPlainJsonObject(entry) || typeof entry.id !== "string") return entry;
		const id = normalizeReviewFindingId(entry.id);
		if (!id || id === entry.id) return entry;
		changed = true;
		return { ...entry, id };
	});
	return changed ? next : entries;
}

/** Validate that a structured finding is JSON-safe and bounded in depth. */
function validateFindingJson(value: unknown, depth: number, seen: Set<object>): string | undefined {
	if (value === null || typeof value === "string" || typeof value === "boolean") return undefined;
	if (typeof value === "number") return Number.isFinite(value) ? undefined : "contains a non-finite number";
	if (typeof value !== "object") return `contains unsupported ${typeof value}`;
	if (depth > MAX_FINDING_DEPTH) return "is nested too deeply";
	if (seen.has(value)) return "contains a cycle";
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			for (let index = 0; index < value.length; index += 1) {
				if (!(index in value)) return "contains an array hole";
				const detail = validateFindingJson(value[index], depth + 1, seen);
				if (detail) return detail;
			}
			return undefined;
		}
		if (!isPlainJsonObject(value)) return "contains a non-JSON object";
		if (Object.getOwnPropertySymbols(value).length > 0) return "contains symbol keys";
		for (const key of Object.keys(value)) {
			const detail = validateFindingJson(value[key], depth + 1, seen);
			if (detail) return detail;
		}
		return undefined;
	} finally {
		seen.delete(value);
	}
}

function validateFindingEntry(entry: unknown): string | undefined {
	if (typeof entry === "string") return undefined;
	if (!isPlainJsonObject(entry)) return "must be a string or a JSON object";
	return validateFindingJson(entry, 0, new Set<object>());
}

function findingString(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function normalizeFindingSeverity(value: unknown, summary: string): "P0" | "P1" | "P2" | "P3" {
	const raw = typeof value === "string" ? value.trim().toUpperCase() : "";
	const tagged = /\[?(P[0-3])\]?/i.exec(raw)?.[1]?.toUpperCase();
	const fromSummary = /\[?(P[0-3])\]?/i.exec(summary)?.[1]?.toUpperCase();
	const picked = tagged ?? fromSummary;
	return picked === "P0" || picked === "P1" || picked === "P2" || picked === "P3" ? picked : "P1";
}

function normalizeFindingDisposition(value: unknown): "open" | "fixed" | "disproved" | "deferred" {
	const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
	if (raw === "fixed" || raw === "resolved" || raw === "addressed") return "fixed";
	if (raw === "disproved" || raw === "invalid" || raw === "false-positive" || raw === "dismissed") return "disproved";
	if (raw === "deferred" || raw === "accepted" || raw === "accepted_with_notes") return "deferred";
	return "open";
}

/** Mirror the review ledger's blocking semantics when deciding fail-closed truncation. */
function findingIsBlockingForReport(entry: unknown): boolean {
	if (typeof entry === "string") {
		const summary = entry.trim();
		return normalizeFindingSeverity(undefined, summary) !== "P3";
	}
	if (!isPlainJsonObject(entry)) return true;
	const summary =
		findingString(entry.summary) ||
		findingString(entry.title) ||
		findingString(entry.description) ||
		findingString(entry.text) ||
		"Review finding";
	const severity = normalizeFindingSeverity(entry.severity ?? entry.priority, summary);
	let disposition = normalizeFindingDisposition(entry.disposition ?? entry.status);
	const supportingEvidence =
		findingString(entry.supportingEvidence) ||
		findingString(entry.verification) ||
		findingString(entry.resolutionEvidence) ||
		findingString(entry.reason);
	if ((disposition === "fixed" || disposition === "disproved") && !supportingEvidence) disposition = "open";
	// A reviewer cannot self-accept deferred risk; the ledger keeps it open.
	if (disposition === "deferred") disposition = "open";
	return disposition === "open" && severity !== "P3";
}

function sanitizeAndBoundFindingNode(value: unknown): { value: unknown; truncated: boolean } {
	if (typeof value === "string") {
		const bounded = boundReportText(value);
		return { value: bounded.content, truncated: bounded.truncated };
	}
	if (value === null || typeof value === "number" || typeof value === "boolean") {
		return { value, truncated: false };
	}
	if (Array.isArray(value)) {
		let truncated = value.length > MAX_FINDING_ARRAY_ITEMS;
		const entries = value.slice(0, MAX_FINDING_ARRAY_ITEMS).map((entry) => {
			const result = sanitizeAndBoundFindingNode(entry);
			if (result.truncated) truncated = true;
			return result.value;
		});
		return { value: entries, truncated };
	}
	const source = value as Record<string, unknown>;
	const target: Record<string, unknown> = {};
	const keys = Object.keys(source);
	let truncated = keys.length > MAX_FINDING_OBJECT_KEYS;
	for (const rawKey of keys.slice(0, MAX_FINDING_OBJECT_KEYS)) {
		const key = boundReportText(rawKey);
		if (key.truncated) truncated = true;
		const entry = sanitizeAndBoundFindingNode(source[rawKey]);
		if (entry.truncated) truncated = true;
		target[key.content] = entry.value;
	}
	return { value: target, truncated };
}

function shortenLongestString(root: unknown, excessBytes: number): boolean {
	let best: { parent: Record<string, unknown> | unknown[] | { value: unknown }; key: string | number; bytes: number; value: string } | undefined;
	const visit = (node: unknown, parent: Record<string, unknown> | unknown[] | { value: unknown }, key: string | number): void => {
		if (typeof node === "string") {
			const bytes = Buffer.byteLength(node, "utf8");
			if (best === undefined || bytes > best.bytes) best = { parent, key, bytes, value: node };
			return;
		}
		if (node === null || typeof node !== "object") return;
		if (Array.isArray(node)) node.forEach((entry, index) => visit(entry, node, index));
		else for (const childKey of Object.keys(node)) visit((node as Record<string, unknown>)[childKey], node as Record<string, unknown>, childKey);
	};
	const holder = { value: root as unknown };
	visit(root, holder, "value");
	if (best === undefined) return false;
	const excess = Math.max(1, excessBytes + 2);
	const targetBytes = Math.max(0, Buffer.byteLength(best.value, "utf8") - excess);
	let next = utf8Prefix(best.value, targetBytes);
	if (next === best.value) next = best.value.slice(0, -1);
	if (next === best.value) return false;
	(best.parent as Record<string | number, unknown>)[best.key] = next;
	return true;
}

function pruneTrailingJsonValue(root: unknown): boolean {
	if (Array.isArray(root)) {
		if (root.length === 0) return false;
		root.pop();
		return true;
	}
	if (root !== null && typeof root === "object") {
		const keys = Object.keys(root);
		const last = keys[keys.length - 1];
		if (last === undefined) return false;
		delete (root as Record<string, unknown>)[last];
		return true;
	}
	return false;
}

function shrinkJsonValueToBudget(value: unknown, maxBytes: number): unknown | undefined {
	if (maxBytes < 2) return undefined;
	let current: unknown;
	try {
		current = JSON.parse(JSON.stringify(value));
	} catch {
		return undefined;
	}
	for (let attempt = 0; attempt < 4096; attempt += 1) {
		const bytes = Buffer.byteLength(JSON.stringify(current), "utf8");
		if (bytes <= maxBytes) return current;
		if (shortenLongestString(current, bytes - maxBytes)) continue;
		if (pruneTrailingJsonValue(current)) continue;
		return undefined;
	}
	return undefined;
}

interface FindingsBounds {
	findings: unknown[];
	truncated: boolean;
	blockingTruncated: boolean;
}

type SanitizedFindings =
	| ({ ok: true } & FindingsBounds)
	| { ok: false; error: string };

/**
 * Sanitize nested finding data (keys and strings), then enforce byte/depth
 * bounds. Valid review contracts keep their structure; any truncation that
 * would alter or drop a blocking finding is reported so callers can fail
 * closed instead of presenting a partial blocker as a clean result.
 */
function sanitizeAndBoundFindings(raw: unknown[]): SanitizedFindings {
	let truncated = raw.length > MAX_REPORT_FINDINGS;
	let blockingTruncated = false;
	if (truncated) {
		const dropped = raw.slice(MAX_REPORT_FINDINGS);
		const inspect = Math.min(dropped.length, MAX_DROPPED_FINDINGS_CHECK);
		for (let index = 0; index < inspect; index += 1) {
			if (findingIsBlockingForReport(dropped[index])) {
				blockingTruncated = true;
				break;
			}
		}
		// Beyond the inspection budget, assume a dropped entry could block.
		if (!blockingTruncated && dropped.length > inspect) blockingTruncated = true;
	}
	const retained = raw.slice(0, MAX_REPORT_FINDINGS);
	for (let index = 0; index < retained.length; index += 1) {
		const detail = validateFindingEntry(retained[index]);
		if (detail) return { ok: false, error: `entry ${index + 1} ${detail}` };
	}
	const sanitized = sanitizeWorkerContext(canonicalizeFindingIds(retained));
	if (!Array.isArray(sanitized)) return { ok: false, error: "could not be sanitized as an array" };
	const blockingFlags: boolean[] = [];
	const bounded: unknown[] = [];
	for (const entry of sanitized) {
		const blocking = findingIsBlockingForReport(entry);
		const result = sanitizeAndBoundFindingNode(entry);
		blockingFlags.push(blocking);
		if (result.truncated) {
			truncated = true;
			if (blocking) blockingTruncated = true;
		}
		bounded.push(result.value);
	}
	if (Buffer.byteLength(JSON.stringify(bounded), "utf8") <= MAX_FINDINGS_BYTES) {
		return { ok: true, findings: bounded, truncated, blockingTruncated };
	}
	truncated = true;
	const kept: unknown[] = [];
	let used = 2; // []
	for (let index = 0; index < bounded.length; index += 1) {
		const item = bounded[index]!;
		const blocking = blockingFlags[index]!;
		const itemBytes = Buffer.byteLength(JSON.stringify(item), "utf8");
		const comma = kept.length > 0 ? 1 : 0;
		if (used + comma + itemBytes <= MAX_FINDINGS_BYTES) {
			kept.push(item);
			used += comma + itemBytes;
			continue;
		}
		const available = MAX_FINDINGS_BYTES - used - comma;
		const shrunk = available >= 2 ? shrinkJsonValueToBudget(item, available) : undefined;
		if (shrunk !== undefined) {
			const shrunkBytes = Buffer.byteLength(JSON.stringify(shrunk), "utf8");
			if (used + comma + shrunkBytes <= MAX_FINDINGS_BYTES) {
				kept.push(shrunk);
				used += comma + shrunkBytes;
				if (blocking) blockingTruncated = true;
			}
		}
		for (let dropped = index; dropped < bounded.length; dropped += 1) {
			if (blockingFlags[dropped]) blockingTruncated = true;
		}
		break;
	}
	return { ok: true, findings: kept, truncated, blockingTruncated };
}

function malformedOrSkew(value: unknown, detail: string): ChildReportValidation {
	const version = (value as { version?: unknown } | null)?.version;
	if (typeof version === "number" && Number.isInteger(version) && version !== CHILD_REPORT_VERSION) {
		return {
			ok: false,
			reason: "skew",
			error:
				`${detail}; it is report version ${version} and this parent reads version ${CHILD_REPORT_VERSION}, ` +
				`so the child is probably a different build of this extension`,
		};
	}
	return { ok: false, reason: "malformed", error: detail };
}

/**
 * Validate an already-parsed report envelope.
 *
 * Every field a consumer dereferences is checked, and unknown extra fields are
 * ignored — the same compatibility rule result.ts applies to `result.json`.
 * A rejection is a value, never an exception.
 */
export function validateChildReport(value: unknown): ChildReportValidation {
	if (value === undefined) {
		return { ok: false, reason: "missing", error: "the child supplied no subagent-report block" };
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return malformedOrSkew(value, "the subagent-report block must be a JSON object");
	}
	const candidate = value as Record<string, unknown>;
	if (typeof candidate.version !== "number" || !Number.isInteger(candidate.version)) {
		return malformedOrSkew(value, "version is missing or is not an integer");
	}
	if (typeof candidate.status !== "string" || !REPORT_STATUSES.has(candidate.status)) {
		return malformedOrSkew(value, `status is ${JSON.stringify(candidate.status)}, not "ok", "blocked" or "failed"`);
	}
	if (typeof candidate.summary !== "string") {
		return malformedOrSkew(value, "summary is missing or is not a string");
	}
	const lists: Record<"files" | "commands" | "unresolved", string[] | undefined> = {
		files: undefined,
		commands: undefined,
		unresolved: undefined,
	};
	for (const field of ["files", "commands", "unresolved"] as const) {
		const raw = candidate[field];
		if (raw === undefined) continue;
		if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== "string")) {
			return malformedOrSkew(value, `${field} must be an array of strings when present`);
		}
		lists[field] = raw as string[];
	}
	let findings: unknown[] | undefined;
	let findingsTruncated = false;
	if (candidate.findings !== undefined) {
		if (!Array.isArray(candidate.findings)) {
			return malformedOrSkew(value, "findings must be an array when present");
		}
		const bounded = sanitizeAndBoundFindings(candidate.findings);
		if (!bounded.ok) return malformedOrSkew(value, `findings ${bounded.error}`);
		if (bounded.blockingTruncated) {
			return malformedOrSkew(
				value,
				"findings contain a blocking finding that would be truncated by the report bound; refusing an incomplete blocking review",
			);
		}
		findings = bounded.findings;
		findingsTruncated = bounded.truncated;
	}
	let revision: string | undefined;
	let revisionTruncated = false;
	if (candidate.revision !== undefined) {
		if (typeof candidate.revision !== "string") {
			return malformedOrSkew(value, "revision must be a string when present");
		}
		const bounded = boundReportText(candidate.revision);
		revision = bounded.content;
		revisionTruncated = bounded.truncated;
	}
	const report: ChildReport = {
		version: candidate.version,
		status: candidate.status as ReportStatus,
		summary: candidate.summary,
		...(lists.files === undefined ? {} : { files: lists.files }),
		...(lists.commands === undefined ? {} : { commands: lists.commands }),
		...(lists.unresolved === undefined ? {} : { unresolved: lists.unresolved }),
		...(findings === undefined ? {} : { findings }),
		...(revision === undefined ? {} : { revision }),
	};
	const truncated = findingsTruncated || revisionTruncated;
	return candidate.version === CHILD_REPORT_VERSION
		? { ok: true, report, ...(truncated ? { truncated: true } : {}) }
		: { ok: true, report, skew: { writer: candidate.version, reader: CHILD_REPORT_VERSION }, ...(truncated ? { truncated: true } : {}) };
}

interface ReportBlockRange {
	start: number;
	end: number;
}

/** Offsets of the last report block's JSON content, matching extractReportBlock. */
function findLastReportBlockRange(text: string): ReportBlockRange | undefined {
	let found: ReportBlockRange | undefined;
	let open: { start: number } | undefined;
	let lineStart = 0;
	while (lineStart <= text.length) {
		const newline = text.indexOf("\n", lineStart);
		const lineEnd = newline === -1 ? text.length : newline;
		const rawLine = text.slice(lineStart, lineEnd);
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		const trimmed = line.trim();
		if (open === undefined) {
			const opener = /^(```+|~~~+)\s*(.*)$/.exec(trimmed);
			if (opener && opener[2]?.toLowerCase().split(/\s+/, 1)[0] === REPORT_FENCE) {
				open = { start: newline === -1 ? text.length : newline + 1 };
			}
		} else if (/^(```+|~~~+)\s*$/.test(trimmed)) {
			found = { start: open.start, end: lineStart };
			open = undefined;
		}
		if (newline === -1) break;
		lineStart = newline + 1;
	}
	if (open !== undefined) found = { start: open.start, end: text.length };
	return found;
}

/**
 * Sanitize text while treating a report's findings structurally. Generic string
 * redaction would otherwise collapse distinct finding ids before the ledger
 * can hash them, or corrupt a JSON block that already contains `[redacted]`.
 */
export function sanitizeReportTextPreservingFindings(
	text: string,
	sanitizeText: (value: string) => string,
): string {
	const range = findLastReportBlockRange(text);
	if (!range) return sanitizeText(text);
	const rawBlock = text.slice(range.start, range.end);
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawBlock);
	} catch {
		return sanitizeText(text);
	}
	if (!isPlainJsonObject(parsed) || !Array.isArray(parsed.findings)) return sanitizeText(text);
	const prepared = { ...parsed, findings: canonicalizeFindingIds(parsed.findings) };
	const sanitized = sanitizeWorkerContext(prepared);
	if (!isPlainJsonObject(sanitized)) return sanitizeText(text);
	const trailing = /\r?\n$/.exec(rawBlock)?.[0] ?? "";
	return (
		sanitizeText(text.slice(0, range.start)) +
		JSON.stringify(sanitized) +
		trailing +
		sanitizeText(text.slice(range.end))
	);
}

/**
 * Find the last fenced `subagent-report` block in a child's final text.
 *
 * Last, not first: a child may quote the instruction earlier in its answer. An
 * unterminated block is taken to the end of the text rather than discarded,
 * because a writer whose stream was cut off still wrote something usable in
 * every other respect.
 */
function extractReportBlock(text: string): string | undefined {
	const lines = text.split(/\r?\n/);
	let block: string[] | undefined;
	let found: string | undefined;
	for (const line of lines) {
		const trimmed = line.trim();
		if (block === undefined) {
			const opener = /^(```+|~~~+)\s*(.*)$/.exec(trimmed);
			if (opener && opener[2]?.toLowerCase().split(/\s+/, 1)[0] === REPORT_FENCE) block = [];
			continue;
		}
		if (/^(```+|~~~+)\s*$/.test(trimmed)) {
			found = block.join("\n");
			block = undefined;
			continue;
		}
		block.push(line);
	}
	if (block !== undefined) found = block.join("\n");
	return found;
}

/** Parse the envelope out of a child's final text. Never throws. */
export function parseChildReportText(text: string): ChildReportValidation {
	const block = extractReportBlock(text);
	if (block === undefined) {
		return { ok: false, reason: "missing", error: "the child's final text carries no subagent-report block" };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(block);
	} catch (error) {
		return {
			ok: false,
			reason: "malformed",
			error: `the subagent-report block is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	return validateChildReport(parsed);
}

/**
 * Prefer the child's structured field, then its text.
 *
 * A child from this build sends both; an older child sends only text; a newer
 * child may send a report shape this parent cannot read while its text still
 * carries a readable envelope. Only when both fail does the result degrade, and
 * the more specific of the two failures is the one reported.
 */
export function resolveChildReport(report: unknown, text: string): ChildReportValidation {
	const structured = validateChildReport(report);
	if (structured.ok) return structured;
	const parsed = parseChildReportText(text);
	if (parsed.ok) return parsed;
	return structured.reason === "missing" ? parsed : structured;
}

/** Bound a report's own fields with pi's truncation limits. */
export function boundChildReport(report: ChildReport): BoundedReport {
	const summary = truncateHead(sanitizeReportText(report.summary), { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
	const boundList = (values: string[] | undefined): { values?: string[]; truncated: boolean } => {
		if (values === undefined) return { truncated: false };
		// Joined and re-split because pi's helpers bound text, not arrays. Report
		// list entries are single-line paths and commands in practice, so this is
		// the same window a text field would get.
		const bound = truncateHead(values.map(sanitizeReportText).join("\n"), { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
		return { values: bound.content ? bound.content.split("\n") : [], truncated: bound.truncated };
	};
	const files = boundList(report.files);
	const commands = boundList(report.commands);
	const unresolved = boundList(report.unresolved);
	let findings: unknown[] | undefined;
	let findingsTruncated = false;
	let blockingFailure = false;
	if (report.findings !== undefined) {
		const bounded = Array.isArray(report.findings)
			? sanitizeAndBoundFindings(report.findings)
			: ({ ok: false, error: "must be an array" } as const);
		if (!bounded.ok) {
			findings = [];
			findingsTruncated = true;
			blockingFailure = true;
		} else {
			findings = bounded.findings;
			findingsTruncated = bounded.truncated;
			if (bounded.blockingTruncated) blockingFailure = true;
		}
	}
	const revisionBound = report.revision === undefined ? undefined : boundReportText(report.revision);
	const status = blockingFailure && report.status === "ok" ? "blocked" : report.status;
	return {
		status,
		summary: summary.content,
		...(files.values === undefined ? {} : { files: files.values }),
		...(commands.values === undefined ? {} : { commands: commands.values }),
		...(unresolved.values === undefined ? {} : { unresolved: unresolved.values }),
		...(findings === undefined ? {} : { findings }),
		...(revisionBound === undefined ? {} : { revision: revisionBound.content }),
		truncated:
			summary.truncated ||
			files.truncated ||
			commands.truncated ||
			unresolved.truncated ||
			findingsTruncated ||
			(revisionBound?.truncated ?? false),
	};
}

/**
 * Build the run-record copy of a report from its parse result and artifact head.
 *
 * Pure, so the degradation and skew cases can be asserted without a watcher.
 * `degradation` lets a caller replace the parse failure with a more specific
 * one (an artifact write error, for instance).
 */
export function buildRunReport(options: {
	artifactPath: string;
	head: ReportHead;
	parsed: ChildReportValidation;
	degradation?: string;
}): RunReport {
	const base: RunReport = {
		artifactPath: options.artifactPath,
		artifactBytes: options.head.bytes,
		head: sanitizeReportText(options.head.head),
		truncated: options.head.truncated,
	};
	if (!options.parsed.ok) {
		return { ...base, degradation: sanitizeReportText(options.degradation ?? options.parsed.error) };
	}
	const bounded = boundChildReport(options.parsed.report);
	return {
		...base,
		version: options.parsed.report.version,
		status: bounded.status,
		summary: bounded.summary,
		...(bounded.files === undefined ? {} : { files: bounded.files }),
		...(bounded.commands === undefined ? {} : { commands: bounded.commands }),
		...(bounded.unresolved === undefined ? {} : { unresolved: bounded.unresolved }),
		...(bounded.findings === undefined ? {} : { findings: bounded.findings }),
		...(bounded.revision === undefined ? {} : { revision: bounded.revision }),
		truncated: base.truncated || bounded.truncated || options.parsed.truncated === true,
		...(options.degradation === undefined ? {} : { degradation: sanitizeReportText(options.degradation) }),
		...(options.parsed.skew === undefined ? {} : { skew: options.parsed.skew }),
	};
}

/**
 * Write the complete final text as the artifact.
 *
 * Atomic rename, like every other file this extension publishes: the parent is
 * the only writer here, but a reader must never see a half-written report.
 */
export async function writeReportArtifact(filePath: string, text: string): Promise<void> {
	const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
	await writeFile(temporaryPath, sanitizeReportText(text), { encoding: "utf8", mode: 0o600 });
	try {
		await rename(temporaryPath, filePath);
	} catch (error) {
		// A failed rename (a directory in the way, a read-only run dir) would
		// otherwise leave the write behind in the run dir forever.
		await rm(temporaryPath, { force: true });
		throw error;
	}
}

/**
 * Read a bounded head of an artifact and report its full size.
 *
 * Only one truncation window is read, plus one byte to tell "exactly at the
 * bound" from "longer than the bound". `bytes` comes from `stat`, so a consumer
 * learns the real size without the parent ever holding the file in memory.
 */
export async function readReportHead(filePath: string): Promise<ReportHead> {
	const info = await stat(filePath);
	const handle = await open(filePath, "r");
	let raw: string;
	let bytesRead: number;
	try {
		const window = Math.min(info.size, DEFAULT_MAX_BYTES + 1);
		const buffer = Buffer.alloc(window);
		const read = await handle.read(buffer, 0, window, 0);
		bytesRead = read.bytesRead;
		raw = buffer.subarray(0, bytesRead).toString("utf8");
	} finally {
		await handle.close();
	}
	const truncated = truncateHead(raw, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
	return {
		head: truncated.content,
		bytes: info.size,
		truncated: truncated.truncated || info.size > bytesRead,
	};
}

/**
 * The child-facing instruction, appended to every delegated task prompt.
 *
 * Exported so a test can assert the prompt and the parser cannot drift: the
 * fence tag here is the one `extractReportBlock` looks for, and the schema in
 * the example is the one `validateChildReport` accepts.
 */
export const CHILD_REPORT_INSTRUCTION = `## Final report

End your final message with exactly one fenced block tagged \`subagent-report\`,
as the last thing you write. It is a machine-readable summary for your parent;
the rest of your message is still the answer a human reads, so do not replace it.

\`\`\`${REPORT_FENCE}
{"version":${CHILD_REPORT_VERSION},"status":"ok","summary":"one or two sentences: what you did and whether it worked","files":["path/to/changed-file"],"commands":["command you ran to verify"],"unresolved":["anything still open"],"revision":"git-head","findings":[]}
\`\`\`

Rules:
- \`status\` is "ok" when the task is done, "blocked" when you stopped because a
  decision is needed, and "failed" when it did not work.
- Reviewers: set \`status\` to "blocked" (not "ok") whenever a finding must
  block settlement; reserve \`unresolved\` on "ok" for non-blocking follow-up
  notes (or \`[]\` when clean). Include a \`revision\` identifying the reviewed
  code state and a \`findings\` array following the findings contract in your
  task prompt. Each finding needs a stable \`id\`, \`severity\`, \`summary\`,
  original \`evidence\`, \`revision\`, and \`disposition\`; a fixed or disproved
  finding needs \`supportingEvidence\`.
- \`summary\` is required. \`files\`, \`commands\`, \`unresolved\`, \`revision\` and
  \`findings\` are optional; use \`[]\` when there is nothing to list.
- List the files you changed, the commands you ran to verify the work, and any
  question the parent must answer. Do not invent entries: leave a list out when
  it does not apply.`;

/** The task prompt every child receives: the sanitized brief, then the report contract. */
export function buildChildTaskPrompt(task: string | WorkerBrief): string {
	const sanitized = sanitizeWorkerContext(task);
	const body = typeof sanitized === "string" ? sanitized : JSON.stringify(sanitized, null, 2);
	return `# Delegated task\n\n${body}\n\n${CHILD_REPORT_INSTRUCTION}\n`;
}
