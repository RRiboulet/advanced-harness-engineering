// Run text sanitization and display-safe text extraction helpers.

import {
	isReadOnlyWorkerBashRole,
	redactSecrets,
} from "../../orchestrator/events.ts";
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

export function sanitizeRunText(value: string): string {
	const sanitized = sanitizeWorkerContext(value);
	return typeof sanitized === "string" ? sanitized : redactSecrets(value);
}

export function isReadOnlySubagentRole(role?: string): boolean {
	return isReadOnlyWorkerBashRole(role);
}
