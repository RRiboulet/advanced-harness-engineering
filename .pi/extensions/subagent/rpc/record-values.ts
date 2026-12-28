// Narrow record/value helpers shared by RPC message, usage and activity owners.

import { redactSecrets } from "../../orchestrator/events.ts";
import { extractTextFromContent } from "../../orchestrator/skipped-tests.ts";
import { usageFromProvider, type RunUsage } from "../usage.ts";

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function extractToolResultText(result: unknown): string {
	if (typeof result === "string") return result;
	if (!isRecord(result)) return "";
	return extractTextFromContent(result.content);
}

export function parseRpcUsage(raw: unknown, turns: number): RunUsage | undefined {
	return usageFromProvider(raw, turns);
}

export function extractToolScope(args: unknown): string | undefined {
	if (!isRecord(args)) return undefined;
	for (const key of ["path", "command", "query", "pattern"]) {
		const value = args[key];
		if (typeof value === "string" && value.trim()) {
			return redactSecrets(value.trim()).slice(0, 120);
		}
	}
	return undefined;
}
