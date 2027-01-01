// Wave 6 read-only provenance, truthful vocabulary, and sanitization contract.
//
// Shared by W6 presentation surfaces. This module never stores state, mutates
// owner outputs, executes or interpolates untrusted content, or promotes a
// lower-confidence state into a verdict, fresh proof, or zero. Missing data is
// reported as `unknown`/`unavailable`, never fabricated.

import { redactSecrets } from "./advisor.ts";

const PARTIAL_SECRET_BODY =
	String.raw`(?:sk-[A-Za-z0-9_-]*|gh[pousr]_[A-Za-z0-9_]*|github_pat_[A-Za-z0-9_]*|AKIA[0-9A-Z]*|xox[baprs]-[A-Za-z0-9-]*|Bearer\s+[A-Za-z0-9._~+/=-]+|Basic\s+[A-Za-z0-9+/=]+)`;
const PARTIAL_SECRET_RE = new RegExp(String.raw`\b${PARTIAL_SECRET_BODY}`, "giu");
const PARTIAL_SECRET_ANY_RE = new RegExp(PARTIAL_SECRET_BODY, "giu");
const WHITESPACE_SPLIT_RE = /[ \t]*[\t\n]+[ \t]*/g;
const AUTH_SCHEME_JOINED_RE = /\b(?:Bearer|Basic)[A-Za-z0-9._~+/=-]+/giu;
const ANSI_ESCAPE_RE =
	/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]?|\x1b[ -/]+[@-~]|\x1b[0-Z\\^-~]|\x1b/g;
const C1_CONTROL_SEQUENCE_RE =
	/\u009d[^\x07\x1b\u009c]*(?:\x07|\x1b\\|\u009c)?|[\u0090\u0098\u009e\u009f][^\x1b\u009c]*(?:\x1b\\|\u009c)?|\u009b[0-?]*[ -/]*[@-~]?/g;
const JOINED_CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f\u0080-\u009f]/g;
const CONTROL_RE = /[\x00-\x1f\x7f\u0080-\u009f]/g;
const URL_SCHEME_START = /[A-Za-z]/u;
const URL_SCHEME_CHAR = /[A-Za-z0-9+.-]/u;
const URL_USERINFO_STOP = /[\s/?#@]/u;

interface UrlUserinfoSpan {
	start: number;
	end: number;
}

/** Find URL userinfo spans in one forward pass; never retry overlapping scheme runs. */
function urlUserinfoSpans(text: string): UrlUserinfoSpan[] {
	const spans: UrlUserinfoSpan[] = [];
	let search = 0;
	while (search < text.length) {
		const marker = text.indexOf("://", search);
		if (marker < 0) break;
		let runStart = marker;
		while (runStart > 0 && URL_SCHEME_CHAR.test(text[runStart - 1]!)) runStart -= 1;
		let validScheme = false;
		for (let index = runStart; index < marker; index += 1) {
			if (URL_SCHEME_START.test(text[index]!) && (index === 0 || !/[A-Za-z0-9_]/u.test(text[index - 1]!))) {
				validScheme = true;
				break;
			}
		}
		const userStart = marker + 3;
		if (!validScheme || userStart >= text.length) {
			search = userStart;
			continue;
		}
		let end = userStart;
		while (end < text.length && !URL_USERINFO_STOP.test(text[end]!)) end += 1;
		if (text[end] === "@") {
			if (end > userStart) {
				spans.push({ start: userStart, end: end + 1 });
				search = end + 1;
				continue;
			}
			search = userStart;
			continue;
		}
		const authority = text.slice(userStart, end);
		const colon = authority.indexOf(":");
		if (colon >= 0) {
			const password = authority.slice(colon + 1);
			// Closed bracketed IPv6 authorities (with optional numeric port) are
			// ordinary hosts, not incomplete userinfo.
			const bracketedHost = /^\[[^\]]*\](?::\d+)?$/.test(authority);
			// A numeric-only suffix is an ordinary host:port (for example
			// http://localhost:3000/dashboard), not incomplete userinfo.
			if (!bracketedHost && password.length > 0 && (colon === 0 || !/^\d+$/.test(password))) {
				spans.push({ start: userStart, end });
				search = end;
				continue;
			}
		}
		search = userStart;
	}
	return spans;
}

function redactUrlUserinfo(text: string): string {
	const spans = urlUserinfoSpans(text);
	if (spans.length === 0) return text;
	let output = "";
	let copied = 0;
	for (const span of spans) {
		output += text.slice(copied, span.start) + (text[span.end - 1] === "@" ? "[redacted]@" : "[redacted]");
		copied = span.end;
	}
	return output + text.slice(copied);
}

function redactPlainDisplayText(text: string): string {
	return redactUrlUserinfo(
		redactSecrets(text).replace(PARTIAL_SECRET_RE, (match) => {
			if (/^bearer\s/iu.test(match)) return "Bearer [redacted]";
			if (/^basic\s/iu.test(match)) return "Basic [redacted]";
			return "[redacted]";
		}),
	);
}

function removeWithMap(
	text: string,
	map: readonly number[],
	regex: RegExp,
): { text: string; map: number[] } {
	const global = new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : `${regex.flags}g`);
	let output = "";
	const outputMap: number[] = [];
	let last = 0;
	for (const match of text.matchAll(global)) {
		const start = match.index ?? 0;
		for (let index = last; index < start; index += 1) {
			output += text[index];
			outputMap.push(map[index] ?? 0);
		}
		last = start + match[0].length;
	}
	for (let index = last; index < text.length; index += 1) {
		output += text[index];
		outputMap.push(map[index] ?? 0);
	}
	return { text: output, map: outputMap };
}

function matchCrossesRemovedControl(map: readonly number[], start: number, end: number): boolean {
	for (let index = start + 1; index < end; index += 1) {
		const previous = map[index - 1];
		const current = map[index];
		if (previous === undefined || current === undefined || current !== previous + 1) return true;
	}
	return false;
}

function mergeSpans(spans: { start: number; end: number }[]): { start: number; end: number }[] {
	const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
	const merged: { start: number; end: number }[] = [];
	for (const span of sorted) {
		const last = merged[merged.length - 1];
		if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
		else merged.push({ ...span });
	}
	return merged;
}

/** Redact credentials split by tab/newline without collapsing unrelated line structure. */
function redactWhitespaceSplits(
	text: string,
): { text: string; spans: { start: number; end: number }[] } | null {
	if (!/[\t\n]/.test(text)) return null;
	const identity = Array.from({ length: text.length }, (_, index) => index);
	const joinedState = removeWithMap(text, identity, WHITESPACE_SPLIT_RE);
	const joined = joinedState.text;
	const joinedMap = joinedState.map;
	const spans: { start: number; end: number }[] = [];
	const addSpan = (start: number, end: number): void => {
		if (!matchCrossesRemovedControl(joinedMap, start, end)) return;
		const textStart = joinedMap[start];
		const textEnd = joinedMap[end - 1];
		if (textStart === undefined || textEnd === undefined) return;
		if (textStart > 0 && /[A-Za-z0-9_]/u.test(text[textStart - 1]!)) return;
		spans.push({ start: textStart, end: textEnd + 1 });
	};
	for (const source of [PARTIAL_SECRET_ANY_RE, AUTH_SCHEME_JOINED_RE]) {
		const regex = new RegExp(source.source, "giu");
		for (const match of joined.matchAll(regex)) {
			const start = match.index ?? 0;
			addSpan(start, start + match[0].length);
		}
	}
	for (const span of urlUserinfoSpans(joined)) addSpan(span.start, span.end);
	if (spans.length === 0) return null;
	const merged = mergeSpans(spans);
	let output = "";
	let copied = 0;
	for (const span of merged) {
		output += text.slice(copied, span.start);
		output += text.slice(span.start, span.end).replace(/[^\r\n]+/g, "[redacted]");
		copied = span.end;
	}
	return { text: output + text.slice(copied), spans: merged };
}

function maskMappedSpans(
	raw: string,
	plainMap: readonly number[],
	spans: readonly { start: number; end: number }[],
): string {
	const chars = raw.split("");
	for (const span of spans) {
		const first = plainMap[span.start];
		const last = plainMap[span.end - 1];
		if (first === undefined || last === undefined) continue;
		for (let index = first; index <= last && index < chars.length; index += 1) chars[index] = " ";
	}
	return chars.join("");
}

function hasJoinedControlSecret(joined: string, map: readonly number[]): boolean {
	const regex = new RegExp(PARTIAL_SECRET_ANY_RE.source, "giu");
	for (const match of joined.matchAll(regex)) {
		const start = match.index ?? 0;
		if (!matchCrossesRemovedControl(map, start, start + match[0].length)) continue;
		// A boundary-valid match is fully replaced by normal redaction; only
		// matches hidden by a removed control at an interior word boundary need
		// fail-closed handling.
		if (start === 0 || !/[A-Za-z0-9_]/u.test(joined[start - 1]!)) continue;
		return true;
	}
	return false;
}

function maskMappedMatches(raw: string, joinedMap: readonly number[], joined: string): string {
	const chars = raw.split("");
	const mask = (start: number, end: number): void => {
		if (end <= start) return;
		const first = joinedMap[start];
		const last = joinedMap[end - 1];
		if (first === undefined || last === undefined) return;
		for (let index = first; index <= last && index < chars.length; index += 1) chars[index] = " ";
	};
	const partial = new RegExp(PARTIAL_SECRET_RE.source, "giu");
	for (const match of joined.matchAll(partial)) {
		const start = match.index ?? 0;
		mask(start, start + match[0].length);
	}
	for (const span of urlUserinfoSpans(joined)) mask(span.start, span.end);
	return chars.join("");
}

function spaceControls(text: string): string {
	return text
		.replace(C1_CONTROL_SEQUENCE_RE, (match) => " ".repeat(match.length))
		.replace(ANSI_ESCAPE_RE, (match) => " ".repeat(match.length))
		.replace(CONTROL_RE, (match) => " ".repeat(match.length));
}

function hasAlternateSecret(text: string): boolean {
	const sequenceSeparated = spaceControls(text);
	const rawSeparated = text.replace(CONTROL_RE, (match) => " ".repeat(match.length));
	return (
		redactPlainDisplayText(sequenceSeparated) !== sequenceSeparated ||
		redactPlainDisplayText(rawSeparated) !== rawSeparated
	);
}

/** Redact credentials and strip terminal control sequences from untrusted display text. */
function redactDisplayText(text: string): string {
	let joinedState = {
		text,
		map: Array.from({ length: text.length }, (_, index) => index),
	};
	for (const regex of [C1_CONTROL_SEQUENCE_RE, ANSI_ESCAPE_RE, JOINED_CONTROL_RE]) {
		joinedState = removeWithMap(joinedState.text, joinedState.map, regex);
	}
	const joined = joinedState.text;
	// Control sequences inserted inside a marker must fail closed, and
	// tab/newline splits redact the full split credential before bounding.
	if (hasJoinedControlSecret(joined, joinedState.map)) {
		return "[redacted]";
	}
	const split = redactWhitespaceSplits(joined);
	if (split !== null) {
		const redactedSplit = redactPlainDisplayText(split.text);
		if (!/[\x00-\x1f\x7f\u0080-\u009f]/.test(text)) return redactedSplit;
		const masked = maskMappedSpans(
			maskMappedMatches(text, joinedState.map, joined),
			joinedState.map,
			split.spans,
		);
		return hasAlternateSecret(masked) ? "[redacted]" : redactedSplit;
	}
	const redacted = redactPlainDisplayText(joined);
	if (redacted !== joined) {
		if (!/[\x00-\x1f\x7f\u0080-\u009f]/.test(text)) return redacted;
		const masked = maskMappedMatches(text, joinedState.map, joined);
		return hasAlternateSecret(masked) ? "[redacted]" : redacted;
	}
	// Control sequences can consume a marker byte or hide a word boundary under
	// a different terminal interpretation. Preflight both separated views and
	// fail closed to a fixed marker if either exposes a secret.
	return hasAlternateSecret(text) ? "[redacted]" : joined;
}

// Lightweight, dependency-free ANSI-aware wrapping for the pure projection layer.
// Keeping this local means importing provenance (or orchestrator/events) never
// pulls the UI package into non-UI hosts or minimal test stubs.
const DISPLAY_ANSI_AT_START_RE =
	/^(?:\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[ -/]+[@-~]|\x1b[0-Z\\^-~])/;
const SGR_SEQUENCE_RE = /^\x1b\[([0-9;]*)m$/;
const ZERO_WIDTH_GRAPHEME_RE = /^(?:\p{Default_Ignorable_Code_Point}|\p{Control}|\p{Mark}|\p{Surrogate})+$/u;
const LEADING_ZERO_WIDTH_RE = /^[\p{Default_Ignorable_Code_Point}\p{Control}\p{Format}\p{Mark}\p{Surrogate}]+/u;
const EMOJI_GRAPHEME_RE = /^\p{RGI_Emoji}$/v;
const WIDE_CODE_POINT_RANGES: readonly (readonly [number, number])[] = [
	[0x1100, 0x115f],
	[0x2e80, 0x303e],
	[0x3041, 0x33ff],
	[0x3400, 0x4dbf],
	[0x4e00, 0x9fff],
	[0xa000, 0xa4cf],
	[0xac00, 0xd7a3],
	[0xf900, 0xfaff],
	[0xfe10, 0xfe19],
	[0xfe30, 0xfe6f],
	[0xff00, 0xff60],
	[0xffe0, 0xffe6],
	[0x1f1e6, 0x1f1ff],
	[0x1f300, 0x1faff],
	[0x20000, 0x3fffd],
];
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function graphemeDisplayWidth(segment: string): number {
	if (segment === "\t") return 3;
	if (segment.length === 1) {
		const code = segment.charCodeAt(0);
		if ((code >= 0x20 && code <= 0x7e) || (code >= 0x2500 && code <= 0x259f)) return 1;
	}
	if (ZERO_WIDTH_GRAPHEME_RE.test(segment)) return 0;
	if (EMOJI_GRAPHEME_RE.test(segment)) return 2;
	const base = [...segment.replace(LEADING_ZERO_WIDTH_RE, "")][0];
	const codePoint = base?.codePointAt(0);
	if (codePoint === undefined) return 0;
	for (const [start, end] of WIDE_CODE_POINT_RANGES) {
		if (codePoint >= start && codePoint <= end) return 2;
	}
	return 1;
}

interface DisplayUnit {
	ansi: boolean;
	text: string;
	width: number;
	space: boolean;
}

interface DisplayToken {
	units: DisplayUnit[];
	width: number;
	whitespace: boolean;
}

function tokenizeDisplayLine(line: string): DisplayToken[] {
	const units: DisplayUnit[] = [];
	let index = 0;
	while (index < line.length) {
		if (line[index] === "\x1b") {
			const match = DISPLAY_ANSI_AT_START_RE.exec(line.slice(index));
			if (match && match[0].length > 0) {
				units.push({ ansi: true, text: match[0], width: 0, space: false });
				index += match[0].length;
				continue;
			}
			units.push({ ansi: false, text: "\x1b", width: 0, space: false });
			index += 1;
			continue;
		}
		let end = index;
		while (end < line.length && line[end] !== "\x1b") end += 1;
		for (const { segment } of graphemeSegmenter.segment(line.slice(index, end))) {
			units.push({
				ansi: false,
				text: segment,
				width: graphemeDisplayWidth(segment),
				space: segment === " ",
			});
		}
		index = end;
	}

	const tokens: DisplayToken[] = [];
	let pendingAnsi: DisplayUnit[] = [];
	let current: DisplayToken | null = null;
	for (const unit of units) {
		if (unit.ansi) {
			if (current) current.units.push(unit);
			else pendingAnsi.push(unit);
			continue;
		}
		if (!current) {
			current = { units: [...pendingAnsi, unit], width: unit.width, whitespace: unit.space };
			pendingAnsi = [];
			continue;
		}
		if (unit.space === current.whitespace) {
			current.units.push(unit);
			current.width += unit.width;
			continue;
		}
		tokens.push(current);
		current = { units: [unit], width: unit.width, whitespace: unit.space };
	}
	if (current) tokens.push(current);
	if (pendingAnsi.length > 0) {
		const last = tokens[tokens.length - 1];
		if (last) last.units.push(...pendingAnsi);
		else tokens.push({ units: pendingAnsi, width: 0, whitespace: false });
	}
	return tokens;
}

function nextActiveSgr(active: string, sequence: string): string {
	const match = SGR_SEQUENCE_RE.exec(sequence);
	if (!match) return active;
	const params = match[1] ?? "";
	if (params === "" || params.split(";").every((part) => part === "" || part === "0")) return "";
	return `${active}${sequence}`;
}

function wrapSingleDisplayLine(line: string, width: number): string[] {
	const tokens = tokenizeDisplayLine(line);
	if (tokens.length === 0) return [""];
	if (tokens.reduce((sum, token) => sum + token.width, 0) <= width) return [line];

	const wrapped: string[] = [];
	let currentLine = "";
	let currentWidth = 0;
	let activeSgr = "";

	const appendUnit = (unit: DisplayUnit): void => {
		currentLine += unit.text;
		if (unit.ansi) activeSgr = nextActiveSgr(activeSgr, unit.text);
		else currentWidth += unit.width;
	};
	const emitCurrent = (): void => {
		wrapped.push(currentLine.trimEnd());
		currentLine = activeSgr;
		currentWidth = 0;
	};

	for (const token of tokens) {
		if (token.width === 0) {
			for (const unit of token.units) appendUnit(unit);
			continue;
		}
		if (token.whitespace) {
			if (currentWidth === 0 && wrapped.length > 0) {
				for (const unit of token.units) if (unit.ansi) appendUnit(unit);
				continue;
			}
			if (currentWidth > 0 && currentWidth + token.width > width) {
				for (const unit of token.units) if (unit.ansi) appendUnit(unit);
				emitCurrent();
				continue;
			}
			if (token.width <= width) {
				for (const unit of token.units) appendUnit(unit);
			} else {
				for (const unit of token.units) if (unit.ansi) appendUnit(unit);
			}
			continue;
		}
		if (token.width > width) {
			if (currentWidth > 0) emitCurrent();
			for (const unit of token.units) {
				if (unit.ansi) {
					appendUnit(unit);
					continue;
				}
				if (currentWidth > 0 && currentWidth + unit.width > width) emitCurrent();
				appendUnit(unit);
			}
			continue;
		}
		if (currentWidth > 0 && currentWidth + token.width > width) emitCurrent();
		for (const unit of token.units) appendUnit(unit);
	}
	if (currentWidth > 0) wrapped.push(currentLine.trimEnd());
	return wrapped.length > 0 ? wrapped : [""];
}

/** Wrap already-redacted display lines to a terminal width without breaking ANSI. */
export function wrapDisplayLines(lines: readonly string[], width: number): string[] {
	const safeWidth = Math.max(1, Math.trunc(width));
	const out: string[] = [];
	for (const line of lines) {
		if (!line) {
			out.push("");
			continue;
		}
		out.push(...wrapSingleDisplayLine(line, safeWidth));
	}
	return out;
}

/** Truncate without splitting surrogate pairs, combining clusters or emoji sequences. */
function truncateDisplayText(text: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	if (text.length <= maxChars) return text;
	if (maxChars === 1) return "…";
	const budget = maxChars - 1;
	let out = "";
	for (const { segment } of graphemeSegmenter.segment(text)) {
		if (out.length + segment.length > budget) break;
		out += segment;
	}
	return `${out}…`;
}

/** Collapse whitespace and cap display text to a single bounded line. */
export function boundDisplayText(text: string, maxChars: number): string {
	const normalized = redactDisplayText(text).replace(/\s+/g, " ").trim();
	if (maxChars <= 0) return "";
	return truncateDisplayText(normalized, maxChars);
}

/** Bound a multi-line detail block, redacting each retained line. */
function boundDisplayLines(
	text: string,
	options: { maxLines: number; maxChars: number },
): { lines: string[]; truncated: boolean } {
	const maxLines = Math.max(1, Math.trunc(options.maxLines));
	const all = redactDisplayText(text)
		.split(/\r?\n/)
		.map((line) => truncateDisplayText(line, options.maxChars));
	const truncated = all.length > maxLines;
	const lines = truncated ? all.slice(0, maxLines - 1) : all;
	if (truncated) lines.push("… details truncated");
	return { lines, truncated };
}

export const STRICT_READINESS_OWNER = "orchestrator.strict-readiness";
export const STRICT_READINESS_SOURCE = "StrictReadinessReport";
export const STRICT_READINESS_VERSION = 1;
export const STRICT_READINESS_KIND = "wave3-r5-strict-readiness-report";

export const PROVENANCE_FRESHNESS = ["fresh", "cached", "stale", "unknown", "unavailable"] as const;
export type ProvenanceFreshness = (typeof PROVENANCE_FRESHNESS)[number];

export const VERIFICATION_FRESHNESS = ["fresh", "executed", "cached", "unknown", "unavailable"] as const;
export type VerificationFreshness = (typeof VERIFICATION_FRESHNESS)[number];

export const COMPLETENESS_STATES = [
	"complete",
	"partial",
	"unknown",
	"truncated",
	"not_run",
	"cancelled",
	"unavailable",
] as const;
export type CompletenessState = (typeof COMPLETENESS_STATES)[number];

export const READINESS_VERDICTS = ["ready", "not-ready"] as const;
export type ReadinessVerdict = (typeof READINESS_VERDICTS)[number];

export const READINESS_NON_VERDICTS = ["unavailable", "stale", "unsupported", "conflict"] as const;
export type ReadinessNonVerdict = (typeof READINESS_NON_VERDICTS)[number];
export type ReadinessStatus = ReadinessVerdict | ReadinessNonVerdict;

export const ENFORCEMENT_MODES = ["warn", "enforce"] as const;
export type EnforcementMode = (typeof ENFORCEMENT_MODES)[number];

export const GUIDANCE_CLASSIFICATIONS = ["guidance", "workflow-state"] as const;
export type GuidanceClassification = (typeof GUIDANCE_CLASSIFICATIONS)[number];

const MAX_PROVENANCE_FIELD_CHARS = 120;
const MAX_PROVENANCE_LINE_CHARS = 240;

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function boundedField(value: unknown, maxChars: number): string {
	if (typeof value !== "string") return "unknown";
	const text = boundDisplayText(value, maxChars);
	return text.length > 0 ? text : "unknown";
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
	return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

export interface ProvenanceInput {
	owner?: unknown;
	source?: unknown;
	scope?: unknown;
	revision?: unknown;
	freshness?: unknown;
}

export interface Provenance {
	owner: string;
	source: string;
	scope: string;
	revision: string;
	freshness: ProvenanceFreshness;
}

/** Normalize owner provenance metadata without mutating or inventing values. */
export function projectProvenance(
	input: unknown,
	options: { maxChars?: number } = {},
): Provenance {
	const maxChars = Math.max(16, Math.trunc(options.maxChars ?? MAX_PROVENANCE_FIELD_CHARS));
	const record = isRecord(input) ? input : {};
	return {
		owner: boundedField(record.owner, maxChars),
		source: boundedField(record.source, maxChars),
		scope: boundedField(record.scope, maxChars),
		revision: boundedField(record.revision, maxChars),
		freshness: isOneOf(record.freshness, PROVENANCE_FRESHNESS) ? record.freshness : "unknown",
	};
}

/** Render provenance as one redacted, bounded display line. */
export function formatProvenance(
	input: unknown,
	options: { maxChars?: number } = {},
): string {
	const maxChars = Math.max(40, Math.trunc(options.maxChars ?? MAX_PROVENANCE_LINE_CHARS));
	const provenance = projectProvenance(input, { maxChars });
	const line =
		`owner: ${provenance.owner} · source: ${provenance.source} · scope: ${provenance.scope}` +
		` · revision: ${provenance.revision} · freshness: ${provenance.freshness}`;
	return boundDisplayText(line, maxChars);
}

export interface ReadinessCandidate {
	id: string;
	base: string;
	head: string;
	policyDigest: string;
}

interface RawCandidate {
	id: string;
	base: string;
	head: string;
	policyDigest: string;
}

function readRawCandidate(value: unknown): RawCandidate | null {
	if (!isRecord(value)) return null;
	const id = typeof value.id === "string" ? value.id.trim() : "";
	const base = typeof value.base === "string" ? value.base.trim() : "";
	const head = typeof value.head === "string" ? value.head.trim() : "";
	const policyDigest = typeof value.policyDigest === "string" ? value.policyDigest.trim() : "";
	if (!id || !base || !head || !policyDigest) return null;
	return { id, base, head, policyDigest };
}

function displayCandidate(raw: RawCandidate, maxChars: number): ReadinessCandidate {
	return {
		id: boundedField(raw.id, maxChars),
		base: boundedField(raw.base, maxChars),
		head: boundedField(raw.head, maxChars),
		policyDigest: boundedField(raw.policyDigest, maxChars),
	};
}

export interface ReadinessProjection {
	status: ReadinessStatus;
	verdict: ReadinessVerdict | null;
	owner: string;
	source: string;
	candidate: ReadinessCandidate | null;
	currentCandidateMatched: boolean | null;
	reason: string;
	provenance: Provenance;
}

export interface ReadinessOptions {
	currentCandidate?: unknown;
	maxChars?: number;
}

function readinessResult(
	status: ReadinessStatus,
	options: {
		candidate?: RawCandidate | null;
		matched?: boolean | null;
		reason: string;
		maxChars: number;
	},
): ReadinessProjection {
	const candidate = options.candidate ? displayCandidate(options.candidate, options.maxChars) : null;
	const verdict = status === "ready" || status === "not-ready" ? status : null;
	const freshness: ProvenanceFreshness =
		status === "stale"
			? "stale"
			: status === "unavailable"
				? "unavailable"
				: status === "ready" || status === "not-ready"
					? options.matched === true
						? "fresh"
						: "unknown"
					: "unknown";
	return {
		status,
		verdict,
		owner: STRICT_READINESS_OWNER,
		source: STRICT_READINESS_SOURCE,
		candidate,
		currentCandidateMatched: options.matched ?? null,
		reason: options.reason,
		provenance: {
			owner: STRICT_READINESS_OWNER,
			source: STRICT_READINESS_SOURCE,
			scope: "readiness",
			revision: candidate?.head ?? "unknown",
			freshness,
		},
	};
}

function canonicalSignature(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalSignature).join(",")}]`;
	if (isRecord(value)) {
		const entries = Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonicalSignature(value[key])}`);
		return `{${entries.join(",")}}`;
	}
	return JSON.stringify(value) ?? "undefined";
}

function reportSignature(report: unknown): string {
	return canonicalSignature(report);
}

const ABSOLUTE_VETO_GATES = ["correctness", "safety", "review", "verification"] as const;
const REQUIRED_REPORT_ARRAYS = [
	"gates",
	"vetoes",
	"commands",
	"attestations",
	"unresolvedP3",
	"deferredFindings",
	"limitations",
] as const;
const REQUIRED_REPORT_RECORDS = ["candidate", "profile", "artifact", "coverage", "progress", "scope"] as const;

interface ReadinessValidationError {
	status: "unavailable" | "unsupported" | "conflict";
	reason: string;
}

function vetoSignature(raw: unknown, fallbackGate?: string): string {
	const record = isRecord(raw) ? raw : {};
	const gate = typeof record.gate === "string" ? record.gate : fallbackGate ?? "unknown";
	const code = typeof record.code === "string" ? record.code : "unknown";
	const summary = typeof record.summary === "string" ? record.summary : "unknown";
	const findingId = typeof record.findingId === "string" ? record.findingId : null;
	const artifactDigest = typeof record.artifactDigest === "string" ? record.artifactDigest : null;
	return canonicalSignature([gate, code, summary, findingId, artifactDigest]);
}

function validateVerdictReport(report: Record<string, unknown>, status: ReadinessVerdict): ReadinessValidationError | null {
	const missingArrays = REQUIRED_REPORT_ARRAYS.filter((key) => report[key] === undefined || report[key] === null);
	const malformedArrays = REQUIRED_REPORT_ARRAYS.filter(
		(key) => report[key] !== undefined && report[key] !== null && !Array.isArray(report[key]),
	);
	const missingRecords = REQUIRED_REPORT_RECORDS.filter((key) => report[key] === undefined || report[key] === null);
	const malformedRecords = REQUIRED_REPORT_RECORDS.filter(
		(key) => report[key] !== undefined && report[key] !== null && !isRecord(report[key]),
	);
	if (missingArrays.length > 0 || missingRecords.length > 0) {
		return {
			status: "unavailable",
			reason: `strict readiness report is missing required proof (${[...missingArrays, ...missingRecords].join(", ")})`,
		};
	}
	if (malformedArrays.length > 0 || malformedRecords.length > 0) {
		return {
			status: "unsupported",
			reason: `strict readiness report proof fields are malformed (${[...malformedArrays, ...malformedRecords].join(", ")})`,
		};
	}
	const profile = report.profile as Record<string, unknown>;
	const candidate = report.candidate as Record<string, unknown>;
	const scope = report.scope as Record<string, unknown>;
	const release = isRecord(scope.release) ? scope.release : {};
	const promotion = isRecord(scope.promotion) ? scope.promotion : {};
	const candidateId = typeof candidate.id === "string" ? candidate.id : "";
	if (
		scope.strictProfile !== "opt-in-only" ||
		scope.readiness !== status ||
		release.approved !== false ||
		release.status !== "not-approved" ||
		promotion.granted !== false ||
		promotion.status !== "not-promoted" ||
		promotion.defaultMode !== "warn" ||
		promotion.adaptiveGuidance !== false
	) {
		return {
			status: "conflict",
			reason: "strict readiness report scope contradicts the opt-in-only/non-promotion contract",
		};
	}
	if (profile.name !== "strict" || typeof profile.policyVersion !== "string" || !profile.policyVersion.trim()) {
		return { status: "unsupported", reason: "strict readiness report profile is malformed" };
	}
	if (profile.optInOnly !== undefined && profile.optInOnly !== true) {
		return { status: "conflict", reason: "strict readiness report profile contradicts the opt-in-only contract" };
	}

	const gatesRaw = report.gates as unknown[];
	if (gatesRaw.length === 0) {
		return { status: "unavailable", reason: "strict readiness report has no ordered gates" };
	}
	const gateRecords: Record<string, unknown>[] = [];
	for (const rawGate of gatesRaw) {
		if (!isRecord(rawGate)) {
			return { status: "unsupported", reason: "strict readiness report gate entry is malformed" };
		}
		if (
			typeof rawGate.id !== "string" ||
			typeof rawGate.order !== "number" ||
			typeof rawGate.passed !== "boolean" ||
			typeof rawGate.status !== "string" ||
			typeof rawGate.summary !== "string" ||
			!Array.isArray(rawGate.vetoes)
		) {
			return { status: "unsupported", reason: "strict readiness report gate entry is malformed" };
		}
		if (rawGate.status !== (rawGate.passed ? "passed" : "vetoed")) {
			return { status: "conflict", reason: "strict readiness report gate passed/status contradict each other" };
		}
		gateRecords.push(rawGate);
	}
	const gateById = new Map(gateRecords.map((gate) => [String(gate.id), gate] as const));
	for (const absolute of ABSOLUTE_VETO_GATES) {
		if (!gateById.has(absolute)) {
			return { status: "unavailable", reason: `strict readiness report is missing the ${absolute} gate` };
		}
	}
	if (status === "ready" && gateRecords.some((gate) => gate.id === "efficiency")) {
		if (gateById.get("efficiency")?.advisory !== true) {
			return { status: "conflict", reason: "efficiency gate must be advisory only" };
		}
	}
	if (status === "not-ready" && gateById.has("efficiency")) {
		return { status: "conflict", reason: "vetoed readiness report must omit the efficiency gate" };
	}

	const reportVetoes = (report.vetoes as unknown[]).map((veto) => vetoSignature(veto));
	const gateVetoes = gateRecords.flatMap((gate) =>
		(gate.vetoes as unknown[]).map((veto) => vetoSignature(veto, String(gate.id))),
	);
	if (status === "not-ready") {
		if (reportVetoes.length === 0 && gateVetoes.length === 0) {
			return { status: "conflict", reason: "not-ready report has no veto proof" };
		}
		const sortedReportVetoes = [...reportVetoes].sort();
		const sortedGateVetoes = [...gateVetoes].sort();
		if (
			sortedReportVetoes.length !== sortedGateVetoes.length ||
			sortedReportVetoes.some((entry, index) => entry !== sortedGateVetoes[index])
		) {
			return { status: "conflict", reason: "strict readiness report vetoes do not match ordered gate vetoes" };
		}
		for (const rawVeto of report.vetoes as unknown[]) {
			if (!isRecord(rawVeto) || typeof rawVeto.gate !== "string" || typeof rawVeto.code !== "string" || typeof rawVeto.summary !== "string") {
				return { status: "unsupported", reason: "strict readiness report veto entry is malformed" };
			}
		}
	}

	for (const rawFinding of report.deferredFindings as unknown[]) {
		if (!isRecord(rawFinding)) {
			return { status: "unsupported", reason: "strict readiness report deferred finding is malformed" };
		}
		if (
			rawFinding.acceptedBy !== "user" ||
			rawFinding.acceptanceProvenance !== "explicit-user-acceptance" ||
			typeof rawFinding.supportingEvidence !== "string" ||
			!rawFinding.supportingEvidence.trim()
		) {
			return {
				status: "conflict",
				reason: "deferred finding lacks explicit user acceptance provenance",
			};
		}
	}

	if (status === "ready") {
		if (reportVetoes.length > 0 || gateVetoes.length > 0) {
			return { status: "conflict", reason: "ready report carries veto proof" };
		}
		if (!gateRecords.every((gate) => gate.passed === true && (gate.vetoes as unknown[]).length === 0)) {
			return { status: "conflict", reason: "ready report has a non-passing gate" };
		}
		if (profile.policyDigest !== candidate.policyDigest) {
			return { status: "conflict", reason: "strict readiness report profile policy digest contradicts candidate" };
		}
		const artifact = report.artifact as Record<string, unknown>;
		if (artifact.status !== "ok" || typeof artifact.digest !== "string" || !artifact.digest.trim()) {
			return { status: "unavailable", reason: "strict readiness report is missing valid artifact proof" };
		}
		if (typeof report.artifactDigest !== "string" || report.artifactDigest !== artifact.digest) {
			return { status: "conflict", reason: "strict readiness report artifact digest contradicts artifact proof" };
		}
		if (typeof artifact.candidateId === "string" && artifact.candidateId && artifact.candidateId !== candidateId) {
			return { status: "conflict", reason: "strict readiness report artifact candidate contradicts report candidate" };
		}
		const commands = report.commands as unknown[];
		const attestations = report.attestations as unknown[];
		if (commands.length === 0) {
			return { status: "unavailable", reason: "strict readiness report is missing command proof" };
		}
		if (attestations.length === 0) {
			return { status: "unavailable", reason: "strict readiness report is missing attestation proof" };
		}
		for (const command of commands) {
			if (!isRecord(command) || command.status !== "passed" || command.exitCode !== 0 || typeof command.outputDigest !== "string") {
				return { status: "conflict", reason: "ready report has a non-passing command proof" };
			}
		}
		for (const attestation of attestations) {
			if (!isRecord(attestation)) {
				return { status: "unsupported", reason: "ready report attestation proof is malformed" };
			}
			const isolation = isRecord(attestation.isolation) ? attestation.isolation : null;
			const passed =
				attestation.status === "passed" &&
				attestation.reason === "ok" &&
				attestation.executed === true &&
				attestation.exitCode === 0 &&
				attestation.timedOut === false &&
				attestation.truncated === false &&
				isolation !== null &&
				isolation.available === true &&
				typeof attestation.expectedTests === "number" &&
				attestation.expectedTests > 0 &&
				attestation.observedTests === attestation.expectedTests;
			if (!passed) {
				return { status: "conflict", reason: "ready report has non-passing or unisolated attestation proof" };
			}
		}
	}
	return null;
}

function evaluateReadinessReport(
	report: unknown,
	options: { currentCandidate?: unknown; maxChars: number },
): ReadinessProjection {
	const maxChars = options.maxChars;
	if (!isRecord(report)) {
		return readinessResult("unsupported", { reason: "strict readiness report is malformed", maxChars });
	}
	if (report.version !== STRICT_READINESS_VERSION || report.kind !== STRICT_READINESS_KIND) {
		return readinessResult("unsupported", { reason: "strict readiness report version or kind is unsupported", maxChars });
	}
	if (typeof report.ready !== "boolean" || typeof report.vetoed !== "boolean" || !isOneOf(report.status, READINESS_VERDICTS)) {
		return readinessResult("unsupported", { reason: "strict readiness report fields are malformed", maxChars });
	}
	const reportCandidate = readRawCandidate(report.candidate);
	if (!reportCandidate) {
		return readinessResult("unavailable", { reason: "strict readiness report candidate is incomplete", maxChars });
	}
	const scope = isRecord(report.scope) ? report.scope : null;
	const scopeReadiness = scope && typeof scope.readiness === "string" ? scope.readiness : undefined;
	const contradictory =
		report.ready !== (report.status === "ready") ||
		report.vetoed !== !report.ready ||
		(report.ready === true && Array.isArray(report.vetoes) && report.vetoes.length > 0) ||
		(scopeReadiness !== undefined && scopeReadiness !== report.status);
	if (contradictory) {
		return readinessResult("conflict", {
			candidate: reportCandidate,
			reason: "strict readiness report fields contradict each other",
			maxChars,
		});
	}
	const currentCandidate = readRawCandidate(options.currentCandidate);
	if (!currentCandidate) {
		return readinessResult("unavailable", {
			candidate: reportCandidate,
			matched: null,
			reason: "current candidate is unknown; report candidate is not verified as current",
			maxChars,
		});
	}
	const matched =
		reportCandidate.id === currentCandidate.id &&
		reportCandidate.base === currentCandidate.base &&
		reportCandidate.head === currentCandidate.head &&
		reportCandidate.policyDigest === currentCandidate.policyDigest;
	if (!matched) {
		return readinessResult("stale", {
			candidate: reportCandidate,
			matched: false,
			reason: "strict readiness report candidate does not match the current candidate",
			maxChars,
		});
	}
	const validation = validateVerdictReport(report, report.status);
	if (validation) {
		return readinessResult(validation.status, {
			candidate: reportCandidate,
			matched,
			reason: validation.reason,
			maxChars,
		});
	}
	return readinessResult(report.status, {
		candidate: reportCandidate,
		matched: true,
		reason: "valid current-candidate-matching strict readiness report",
		maxChars,
	});
}

/**
 * Classify a W3 StrictReadinessReport input read-only. `ready`/`not-ready` is a
 * verdict only for a valid, supported, authoritative, current-candidate-matching
 * report; absent/unauthorized/stale/unsupported/conflicting inputs are distinct
 * non-verdict states.
 */
export function projectReadiness(
	input: unknown,
	options: ReadinessOptions = {},
): ReadinessProjection {
	const maxChars = Math.max(16, Math.trunc(options.maxChars ?? MAX_PROVENANCE_FIELD_CHARS));
	if (input === null || input === undefined) {
		return readinessResult("unavailable", { reason: "strict readiness report is absent", maxChars });
	}
	if (Array.isArray(input)) {
		return evaluateReadinessReports(input, { currentCandidate: options.currentCandidate, maxChars });
	}
	if (!isRecord(input)) {
		return readinessResult("unsupported", { reason: "strict readiness report is malformed", maxChars });
	}
	if (input.state === "absent") {
		return readinessResult("unavailable", { reason: "strict readiness report is absent", maxChars });
	}
	if (input.state === "unauthorized") {
		return readinessResult("unavailable", { reason: "strict readiness report is unauthorized", maxChars });
	}
	if (isOneOf(input.state, READINESS_NON_VERDICTS)) {
		return readinessResult(input.state, {
			reason:
				input.state === "unavailable"
					? "strict readiness report is unavailable"
					: input.state === "stale"
						? "strict readiness input is stale"
						: input.state === "unsupported"
							? "strict readiness input is unsupported"
							: "strict readiness inputs conflict",
			maxChars,
		});
	}
	if (input.authorized === false || input.unauthorized === true || input.authoritative === false) {
		return readinessResult("unavailable", { reason: "strict readiness report is unauthorized", maxChars });
	}
	if (Array.isArray(input.reports)) {
		return evaluateReadinessReports(input.reports, { currentCandidate: options.currentCandidate, maxChars });
	}
	if ("report" in input) {
		if (input.report === null || input.report === undefined) {
			return readinessResult("unavailable", { reason: "strict readiness report is absent", maxChars });
		}
		return evaluateReadinessReport(input.report, { currentCandidate: options.currentCandidate, maxChars });
	}
	return evaluateReadinessReport(input, { currentCandidate: options.currentCandidate, maxChars });
}

function evaluateReadinessReports(
	reports: readonly unknown[],
	options: { currentCandidate?: unknown; maxChars: number },
): ReadinessProjection {
	if (reports.length === 0) {
		return readinessResult("unavailable", { reason: "strict readiness report is absent", maxChars: options.maxChars });
	}
	const signatures = new Set(reports.map(reportSignature));
	if (signatures.size > 1) {
		return readinessResult("conflict", {
			reason: "conflicting strict readiness reports were supplied",
			maxChars: options.maxChars,
		});
	}
	return evaluateReadinessReport(reports[0], options);
}

export type VerificationProjectionFreshness =
	| "fresh"
	| "cached"
	| "simulated-proposed-hit"
	| "unknown"
	| "unavailable";

export interface VerificationProjection {
	freshness: VerificationProjectionFreshness;
	completeness: CompletenessState;
	label: string;
	authoritative: boolean;
	proposalOnly: boolean;
	provenance: Provenance;
}

function normalizeCompletenessState(value: unknown): CompletenessState | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase().replace(/-/g, "_");
	return isOneOf(normalized, COMPLETENESS_STATES) ? normalized : undefined;
}

/**
 * Project verification freshness/completeness truthfully. Cached and simulated
 * proposal states are never fresh; unknown/partial/truncated/cancelled/not-run
 * remain explicit; shadow/proposal output is never authoritative.
 */
export function projectVerification(
	input: unknown,
	options: { maxChars?: number } = {},
): VerificationProjection {
	const maxChars = Math.max(16, Math.trunc(options.maxChars ?? MAX_PROVENANCE_FIELD_CHARS));
	const record = isRecord(input) ? input : {};
	const execution = typeof record.execution === "string" ? record.execution.trim().toLowerCase() : "";
	const proposalOnly =
		record.proposalOnly === true ||
		record.simulated === true ||
		execution === "simulated" ||
		execution === "simulated-proposed-hit" ||
		execution === "proposal-only";
	const cached = record.cached === true || execution === "cached";
	const executed = record.executed === true || execution === "executed" || execution === "fresh";
	const unavailable = record.unavailable === true || execution === "unavailable";
	const freshness: VerificationProjectionFreshness = proposalOnly
		? "simulated-proposed-hit"
		: cached
			? "cached"
			: executed
				? "fresh"
				: unavailable || !isRecord(input)
					? "unavailable"
					: "unknown";
	const countsStatus = normalizeCompletenessState(record.countsStatus);
	const completeness: CompletenessState = !isRecord(input)
		? "unavailable"
		: record.cancelled === true || countsStatus === "cancelled"
			? "cancelled"
			: record.notRun === true || countsStatus === "not_run"
				? "not_run"
				: record.truncated === true || countsStatus === "truncated"
					? "truncated"
					: record.unavailable === true || countsStatus === "unavailable"
						? "unavailable"
						: countsStatus === "partial"
							? "partial"
							: countsStatus === "complete"
								? "complete"
								: "unknown";
	const baseLabel =
		freshness === "simulated-proposed-hit"
			? "simulated-proposed-hit (proposal-only)"
			: freshness === "fresh" || freshness === "cached"
				? completeness === "complete"
					? freshness
					: `${freshness} · ${completeness}`
				: freshness === "unknown"
					? completeness === "complete"
						? "unknown"
						: `unknown · ${completeness}`
					: "unavailable";
	const authoritative =
		record.authoritative === true &&
		!proposalOnly &&
		(freshness === "fresh" || freshness === "cached") &&
		completeness === "complete";
	const provenanceFreshness: ProvenanceFreshness =
		freshness === "fresh"
			? "fresh"
			: freshness === "cached"
				? "cached"
				: freshness === "unavailable"
					? "unavailable"
					: "unknown";
	return {
		freshness,
		completeness,
		label: baseLabel,
		authoritative,
		proposalOnly,
		provenance: projectProvenance(
			{
				owner: record.owner,
				source: record.source,
				scope: record.scope,
				revision: record.revision,
				freshness: provenanceFreshness,
			},
			{ maxChars },
		),
	};
}

/** Format a known numeric metric; missing or non-finite values stay unknown. */
export function projectMetric(
	input: unknown,
	options: { unit?: string; missing?: string } = {},
): string {
	if (typeof input === "number" && Number.isFinite(input)) {
		const unit = typeof options.unit === "string" ? options.unit : "";
		return `${input}${unit}`;
	}
	const missing = typeof options.missing === "string" ? boundDisplayText(options.missing, 80) : "";
	return missing.length > 0 ? missing : "unknown";
}

/** Redact and bound arbitrary owner-provided text lines for display. */
export function projectBoundedLines(
	input: unknown,
	options: { maxLines?: number; maxChars?: number } = {},
): { lines: string[]; truncated: boolean } {
	if (typeof input !== "string" || input.trim().length === 0) {
		return { lines: ["unavailable"], truncated: false };
	}
	return boundDisplayLines(input, {
		maxLines: options.maxLines ?? 10,
		maxChars: options.maxChars ?? 240,
	});
}

/** Sanitize owner-provided user-invoked hints as plain data; never execute them. */
export function projectHints(
	input: unknown,
	options: { maxItems?: number; maxChars?: number } = {},
): string[] {
	if (!Array.isArray(input)) return [];
	const maxItems = Math.max(0, Math.trunc(options.maxItems ?? 5));
	const maxChars = Math.max(1, Math.trunc(options.maxChars ?? 160));
	const hints: string[] = [];
	const seen = new Set<string>();
	for (const item of input) {
		if (hints.length >= maxItems) break;
		if (typeof item !== "string") continue;
		const text = boundDisplayText(item, maxChars);
		if (!text || seen.has(text)) continue;
		seen.add(text);
		hints.push(text);
	}
	return hints;
}

export interface GuidanceProjection {
	classification: "guidance";
	machineReadableState: false;
	proof: false;
	owner: string;
	source: string;
	text: string;
}

/** W5 guidance is guidance only: never workflow state or proof. */
export function projectGuidance(
	input: unknown,
	options: { maxChars?: number } = {},
): GuidanceProjection {
	const maxChars = Math.max(16, Math.trunc(options.maxChars ?? MAX_PROVENANCE_LINE_CHARS));
	const record = isRecord(input) ? input : {};
	const rawText =
		typeof input === "string"
			? input
			: typeof record.text === "string"
				? record.text
				: typeof record.summary === "string"
					? record.summary
					: typeof record.label === "string"
						? record.label
						: "";
	const text = boundDisplayText(rawText, maxChars) || "unavailable";
	const provenance = projectProvenance(record, { maxChars: MAX_PROVENANCE_FIELD_CHARS });
	return {
		classification: "guidance",
		machineReadableState: false,
		proof: false,
		owner: provenance.owner,
		source: provenance.source,
		text,
	};
}

export interface EnforcementProjection {
	mode: EnforcementMode | "unknown";
	advisory: boolean;
	label: string;
}

/** Normalize warn/advisory versus enforce without promoting advisory to enforce. */
export function projectEnforcementMode(input: unknown): EnforcementProjection {
	const raw = isRecord(input) ? input.mode : input;
	if (typeof raw !== "string") return { mode: "unknown", advisory: false, label: "unknown" };
	const normalized = raw.trim().toLowerCase();
	if (normalized === "warn" || normalized === "advisory") {
		return { mode: "warn", advisory: true, label: "warn (advisory)" };
	}
	if (normalized === "enforce") return { mode: "enforce", advisory: false, label: "enforce" };
	return { mode: "unknown", advisory: false, label: "unknown" };
}

export type RolloutState = "opt-in" | "default" | "unknown";

/** Normalize opt-in versus default; missing/unknown state never becomes default. */
export function projectRolloutState(input: unknown): { state: RolloutState; label: RolloutState } {
	const raw = isRecord(input) ? input.state : input;
	if (typeof raw !== "string") return { state: "unknown", label: "unknown" };
	const normalized = raw.trim().toLowerCase();
	if (normalized === "opt-in") return { state: "opt-in", label: "opt-in" };
	if (normalized === "default") return { state: "default", label: "default" };
	return { state: "unknown", label: "unknown" };
}
