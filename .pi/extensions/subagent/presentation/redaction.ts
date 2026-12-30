// Shared redaction and bounding for human-facing presentation surfaces.
//
// Presentation must never show raw credentials/tokens or unbounded logs. This
// helper reuses the orchestrator's last-mile redactor and adds partial-token
// patterns so a streaming/truncated secret cannot slip through.

import { redactSecrets } from "../../orchestrator/events.ts";
import { sanitizeAnsiForTui } from "../tui-format.ts";

const PARTIAL_SECRET_RE =
	/\b(?:sk-[A-Za-z0-9_-]*|gh[pousr]_[A-Za-z0-9]*|github_pat_[A-Za-z0-9_]*|AKIA[0-9A-Z]*|xox[baprs]-[A-Za-z0-9-]*|Bearer\s+[A-Za-z0-9._~+/=-]+|Basic\s+[A-Za-z0-9+/=]+)/giu;
const SGR_SEQUENCE_RE = /\x1b\[[0-9;:]*m/g;
const C1_CONTROL_SEQUENCE_RE =
	/\u009d[^\x07\x1b\u009c]*(?:\x07|\x1b\\|\u009c)?|[\u0090\u0098\u009e\u009f][^\x1b\u009c]*(?:\x1b\\|\u009c)?|\u009b[0-?]*[ -/]*[@-~]?/g;
const C1_CONTROL_RE = /[\u0080-\u009f]/g;
const ANSI_SEQUENCE_RE =
	/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]?|\x1b[ -/]+[@-~]|\x1b[0-Z\\^-~]|\x1b/g;
const PLAIN_CONTROL_RE = /[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f]/g;
const CONTROL_RE = /[\x00-\x1f\x7f\u0080-\u009f]/g;
const URL_USERINFO_RE = /([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@]*:[^\s/@]*/gu;
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function redactPlainDisplayText(text: string): string {
	return redactSecrets(text)
		.replace(PARTIAL_SECRET_RE, (match) => {
			if (/^bearer\s/iu.test(match)) return "Bearer [redacted]";
			if (/^basic\s/iu.test(match)) return "Basic [redacted]";
			return "[redacted]";
		})
		.replace(URL_USERINFO_RE, "$1[redacted]");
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

function maskMappedMatches(raw: string, plainMap: readonly number[], plain: string): string {
	const chars = raw.split("");
	for (const regex of [PARTIAL_SECRET_RE, URL_USERINFO_RE]) {
		const global = new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : `${regex.flags}g`);
		for (const match of plain.matchAll(global)) {
			const start = match.index ?? 0;
			const first = plainMap[start];
			const last = plainMap[start + match[0].length - 1];
			if (first === undefined || last === undefined) continue;
			for (let index = first; index <= last && index < chars.length; index += 1) chars[index] = " ";
		}
	}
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
