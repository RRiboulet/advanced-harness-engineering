// Parent role-enabled check through the orchestrator event boundary.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	ORCHESTRATION_EVENTS,
	publishOrchestrationEvent,
	type RoleEnabledCheckPayload,
	type RoleEnabledCheckResult,
} from "../../orchestrator/events.ts";

export type RoleEnabledCheck = (
	role: string | undefined,
	cwd?: string,
	options?: { ignoreDirectBypass?: boolean },
) => RoleEnabledCheckResult | undefined;

export function createRoleCheck(pi: ExtensionAPI): RoleEnabledCheck {
	return (role, cwd, options) => {
		if (typeof role !== "string" || !role.trim()) return undefined;
		const payload: RoleEnabledCheckPayload = {
			role,
			...(cwd ? { cwd } : {}),
			...(options?.ignoreDirectBypass !== undefined
				? { ignoreDirectBypass: options.ignoreDirectBypass }
				: {}),
		};
		publishOrchestrationEvent(pi, ORCHESTRATION_EVENTS.checkRoleEnabled, payload);
		return payload.result;
	};
}
