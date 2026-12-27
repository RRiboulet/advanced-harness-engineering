// Run text sanitization, display-safe text extraction and bounded output helpers.

import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import {
	isReadOnlyWorkerBashRole,
	redactSecrets,
} from "../../orchestrator/events.ts";
import { sanitizeReportTextPreservingFindings } from "../report.ts";
import { sanitizeWorkerContext } from "../worker-brief.ts";

export function textFromAssistant(message: Record<string, unknown>): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } => {
			return Boolean(part && typeof part === "object" && part.type === "text" && typeof part.text === "string");
		})
		.map((part) => part.text)
		.join("\n");
}

function sanitizePlainRunText(value: string): string {
	const sanitized = sanitizeWorkerContext(value);
	return typeof sanitized === "string" ? sanitized : redactSecrets(value);
}

export function sanitizeRunText(value: string): string {
	return sanitizeReportTextPreservingFindings(value, sanitizePlainRunText);
}

export function isReadOnlySubagentRole(role?: string): boolean {
	return isReadOnlyWorkerBashRole(role);
}

/**
 * Bound persisted and displayed run output to pi's standard truncation window,
 * keeping the pointer to the full child transcript when truncation occurred.
 */
export function truncateToolText(text: string): string {
	const truncated = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
	if (!truncated.truncated) return truncated.content;
	return `${truncated.content}\n\n[Output truncated. Full output is available in the child session file.]`;
}
