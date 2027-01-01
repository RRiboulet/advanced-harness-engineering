// Shared redaction and bounding for human-facing presentation surfaces.
//
// Presentation must never show raw credentials/tokens or unbounded logs. This
// helper reuses the orchestrator's last-mile redactor and adds partial-token
// patterns so a streaming/truncated secret cannot slip through.

import { redactSecrets } from "../../orchestrator/events.ts";
import { sanitizeAnsiForTui } from "../tui-format.ts";

const PARTIAL_SECRET_BODY =
	String.raw`(?:sk-[A-Za-z0-9_-]*|gh[pousr]_[A-Za-z0-9_]*|github_pat_[A-Za-z0-9_]*|AKIA[0-9A-Z]*|xox[baprs]-[A-Za-z0-9-]*|Bearer\s+[A-Za-z0-9._~+/=-]+|Basic\s+[A-Za-z0-9+/=]+)`;
const PARTIAL_SECRET_RE = new RegExp(String.raw`\b${PARTIAL_SECRET_BODY}`, "giu");
const PARTIAL_SECRET_ANY_RE = new RegExp(PARTIAL_SECRET_BODY, "giu");
const WHITESPACE_SPLIT_RE = /[ \t]*[\t\n]+[ \t]*/g;
const AUTH_SCHEME_JOINED_RE = /\b(?:Bearer|Basic)[A-Za-z0-9._~+/=-]+/giu;
const SGR_SEQUENCE_RE = /\x1b\[[0-9;:]*m/g;
const C1_CONTROL_SEQUENCE_RE =
	/\u009d[^\x07\x1b\u009c]*(?:\x07|\x1b\\|\u009c)?|[\u0090\u0098\u009e\u009f][^\x1b\u009c]*(?:\x1b\\|\u009c)?|\u009b[0-?]*[ -/]*[@-~]?/g;
const C1_CONTROL_RE = /[\u0080-\u009f]/g;
const ANSI_SEQUENCE_RE =
	/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]?|\x1b[ -/]+[@-~]|\x1b[0-Z\\^-~]|\x1b/g;
const PLAIN_CONTROL_RE = /[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f]/g;
const CONTROL_RE = /[\x00-\x1f\x7f\u0080-\u009f]/g;
const URL_SCHEME_START = /[A-Za-z]/u;
const URL_SCHEME_CHAR = /[A-Za-z0-9+.-]/u;
const URL_USERINFO_STOP = /[\s/?#@]/u;
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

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
			// Numeric-only suffixes are ordinary host:port (for example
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

function maskMappedMatches(raw: string, plainMap: readonly number[], plain: string): string {
	const chars = raw.split("");
	const mask = (start: number, end: number): void => {
		if (end <= start) return;
		const first = plainMap[start];
		const last = plainMap[end - 1];
		if (first === undefined || last === undefined) return;
		for (let index = first; index <= last && index < chars.length; index += 1) chars[index] = " ";
	};
	const partial = new RegExp(PARTIAL_SECRET_RE.source, "giu");
	for (const match of plain.matchAll(partial)) {
		const start = match.index ?? 0;
		mask(start, start + match[0].length);
	}
	for (const span of urlUserinfoSpans(plain)) mask(span.start, span.end);
	return chars.join("");
}

function spaceControls(text: string): string {
	return text
		.replace(C1_CONTROL_SEQUENCE_RE, (match) => " ".repeat(match.length))
		.replace(ANSI_SEQUENCE_RE, (match) => " ".repeat(match.length))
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

/** Redact credentials from display text without mutating the source value. */
export function redactDisplayText(text: string): string {
	const sanitized = sanitizeAnsiForTui(
		text.replace(C1_CONTROL_SEQUENCE_RE, "").replace(C1_CONTROL_RE, ""),
	);
	// Strict SGR is preserved for TUI styling on safe text, but secret detection
	// must see the joined plain text so a control sequence cannot split a marker.
	let plainState = {
		text,
		map: Array.from({ length: text.length }, (_, index) => index),
	};
	for (const regex of [C1_CONTROL_SEQUENCE_RE, C1_CONTROL_RE, ANSI_SEQUENCE_RE, PLAIN_CONTROL_RE]) {
		plainState = removeWithMap(plainState.text, plainState.map, regex);
	}
	const plain = plainState.text;
	// Control sequences inserted inside a marker must fail closed, and
	// tab/newline splits redact the full split credential before bounding.
	if (hasJoinedControlSecret(plain, plainState.map)) {
		return "[redacted]";
	}
	const split = redactWhitespaceSplits(plain);
	if (split !== null) {
		const redactedSplit = redactPlainDisplayText(split.text);
		if (!/[\x00-\x1f\x7f\u0080-\u009f]/.test(text)) return redactedSplit;
		const masked = maskMappedSpans(
			maskMappedMatches(text, plainState.map, plain),
			plainState.map,
			split.spans,
		);
		return hasAlternateSecret(masked) ? "[redacted]" : redactedSplit;
	}
	const redactedPlain = redactPlainDisplayText(plain);
	if (redactedPlain !== plain) {
		if (!/[\x00-\x1f\x7f\u0080-\u009f]/.test(text)) return redactedPlain;
		const masked = maskMappedMatches(text, plainState.map, plain);
		return hasAlternateSecret(masked) ? "[redacted]" : redactedPlain;
	}
	// Control sequences can consume a marker byte or hide a word boundary under
	// a different terminal interpretation. Preflight both separated views and
	// fail closed to a fixed marker if either exposes a secret.
	return hasAlternateSecret(text) ? "[redacted]" : sanitized;
}

/** Truncate without splitting surrogate pairs or combining clusters; drop styling when cut. */
function truncateDisplayText(text: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	if (text.length <= maxChars) return text;
	const plain = text.replace(SGR_SEQUENCE_RE, "");
	if (plain.length <= maxChars) return plain;
	if (maxChars === 1) return "…";
	const budget = maxChars - 1;
	let out = "";
	for (const { segment } of graphemeSegmenter.segment(plain)) {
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
export function boundDisplayLines(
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
