// Worker failure metadata owner: startup/running phase, tool execution,
// external mutation evidence, authorization/policy rejection flags.

import type { ExternalMutationEvidence, RunFailureMetadata } from "../recovery.ts";

export interface FailureState {
	setPromptAccepted(): void;
	noteToolStart(toolName: string | undefined): void;
	noteToolEnd(toolName: string | undefined, isError: boolean): void;
	setPolicyRejection(rejection: RunFailureMetadata["policyRejection"]): void;
	setAuthorizationDenied(denied: boolean): void;
	isPromptAccepted(): boolean;
	sawToolExecution(): boolean;
	snapshot(overrides?: Partial<RunFailureMetadata>): RunFailureMetadata;
}

function isExternalMutationTool(toolName: string | undefined): boolean {
	const normalized = toolName?.trim().toLowerCase() ?? "";
	return (
		normalized === "jira_add_comment" ||
		normalized === "jira_transition_issue" ||
		normalized === "jira_create_issue" ||
		normalized === "jira_update_issue" ||
		normalized.startsWith("mcp__")
	);
}

function integrationForTool(toolName: string | undefined): string | undefined {
	const normalized = toolName?.trim().toLowerCase() ?? "";
	if (normalized.startsWith("jira_")) return "jira";
	if (normalized.startsWith("mcp__")) {
		const server = normalized.split("__")[1];
		if (server) return `mcp:${server === "chrome_devtools" ? "chrome-devtools" : server}`;
	}
	return "local";
}

export function createFailureState(): FailureState {
	let promptAccepted = false;
	let sawToolExecution = false;
	let externalMutation: ExternalMutationEvidence | undefined;
	let policyRejection: RunFailureMetadata["policyRejection"];
	let authorizationDenied = false;

	return {
		setPromptAccepted() {
			promptAccepted = true;
		},
		noteToolStart(toolName) {
			sawToolExecution = true;
			if (isExternalMutationTool(toolName)) {
				externalMutation = {
					...(toolName ? { toolId: toolName } : {}),
					...(integrationForTool(toolName) ? { integrationId: integrationForTool(toolName) } : {}),
					operation: typeof toolName === "string" && toolName.startsWith("jira_")
						? "external:mutate"
						: "external",
				};
			}
		},
		noteToolEnd(toolName, isError) {
			if (isExternalMutationTool(toolName)) {
				externalMutation = {
					...(externalMutation ?? {}),
					...(toolName ? { toolId: toolName } : {}),
					...(integrationForTool(toolName) ? { integrationId: integrationForTool(toolName) } : {}),
					operation: typeof toolName === "string" && toolName.startsWith("jira_") ? "external:mutate" : "external",
					...(isError ? { failed: true } : { succeeded: true }),
				};
			}
		},
		setPolicyRejection(rejection) {
			policyRejection = rejection;
		},
		setAuthorizationDenied(denied) {
			authorizationDenied = denied;
		},
		isPromptAccepted: () => promptAccepted,
		sawToolExecution: () => sawToolExecution,
		snapshot(overrides = {}) {
			return {
				phase: promptAccepted ? "running" : "startup",
				sawToolExecution,
				...(externalMutation ? { externalMutation: { ...externalMutation } } : {}),
				...(policyRejection !== undefined ? { policyRejection } : {}),
				...(authorizationDenied ? { authorizationDenied: true } : {}),
				...overrides,
			};
		},
	};
}
