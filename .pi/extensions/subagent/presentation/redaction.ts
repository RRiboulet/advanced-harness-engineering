// Shared redaction and bounding for human-facing presentation surfaces.
//
// Presentation must never show raw credentials/tokens or unbounded logs. This
// helper reuses the orchestrator's last-mile redactor and adds partial-token
// patterns so a streaming/truncated secret cannot slip through.

import { redactSecrets } from "../../orchestrator/events.ts";
import { sanitizeAnsiForTui } from "../tui-format.ts";

const PARTIAL_SECRET_RE =
	/\b(?:sk-[A-Za-z0-9_-]*|gh[pousr]_[A-Za-z0-9]*|github_pat_[A-Za-z0-9_]*|AKIA[0-9A-Z]*|xox[baprs]-[A-Za-z0-9-]*|Bearer\s+[A-Za-z0-9._~+/=-]+|Basic\s+[A-Za-z0-9+/=]+)/giu;

/** Redact credentials from display text without mutating the source value. */
export function redactDisplayText(text: string): string {
	const redacted = redactSecrets(sanitizeAnsiForTui(text));
	return redacted
		.replace(PARTIAL_SECRET_RE, (match) => {
			if (/^bearer\s/iu.test(match)) return "Bearer [redacted]";
			if (/^basic\s/iu.test(match)) return "Basic [redacted]";
			return "[redacted]";
		})
		.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@]*:[^\s/@]*/gu, "$1[redacted]");
}

/** Collapse whitespace and cap display text to a single bounded line. */
export function boundDisplayText(text: string, maxChars: number): string {
	const normalized = redactDisplayText(text).replace(/\s+/g, " ").trim();
	if (maxChars <= 0) return "";
	if (normalized.length <= maxChars) return normalized;
	if (maxChars === 1) return "…";
	return `${normalized.slice(0, maxChars - 1)}…`;
}

/** Bound a multi-line detail block, redacting each retained line. */
export function boundDisplayLines(
	text: string,
	options: { maxLines: number; maxChars: number },
): { lines: string[]; truncated: boolean } {
	const maxLines = Math.max(1, Math.trunc(options.maxLines));
	const all = redactDisplayText(text)
		.split(/\r?\n/)
		.map((line) => (line.length <= options.maxChars ? line : `${line.slice(0, Math.max(0, options.maxChars - 1))}…`));
	const truncated = all.length > maxLines;
	const lines = truncated ? all.slice(0, maxLines - 1) : all;
	if (truncated) lines.push("… details truncated");
	return { lines, truncated };
}
