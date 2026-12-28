// Protected worker authorization and live policy-sync UI channel.
//
// Owns the trusted launch normalization and once-grant consumption used by both
// protected select flows; reports denial/policy flags to the failure state and
// writes responses through the JSONL transport. It never mutates run status.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	WORKER_POLICY_SYNC_PREFIX,
	buildUnavailableWorkerPolicyRejection,
	normalizeWorkerPolicyModeUpdate,
	parseWorkerPolicySyncTitle,
	serializeWorkerPolicySyncResponse,
	validateWorkerPolicySyncRequest,
	workerPolicyRejection,
	type WorkerPolicyDecision,
	type WorkerPolicySyncHandler,
} from "../../orchestrator/events.ts";
import { isCanonicalExactId, redactSecrets } from "../../orchestrator/events.ts";
import type { RunFailureMetadata } from "../recovery.ts";
import {
	WORKER_AUTHORIZATION_OPTIONS,
	WORKER_AUTHORIZATION_PREFIX,
	bindRequestToLaunch,
	createExactWorkerGrant,
	formatWorkerAuthorizationPrompt,
	normalizeWorkerLaunchRecord,
	parseWorkerAuthorizationTitle,
	serializeWorkerAuthorizationResponse,
	validateExactWorkerGrant,
	validateWorkerAuthorizationRequest,
	type WorkerAuthorizationDecision,
	type WorkerAuthorizationHandler,
	type WorkerAuthorizationResponse,
	type WorkerLaunchRecord,
} from "../worker-authorization.ts";

export interface WorkerSecurityChannel {
	handleProtectedWorkerAuthorization(id: string, method: string, rawTitle: string): Promise<void>;
	handleProtectedWorkerPolicySync(id: string, method: string, rawTitle: string): Promise<void>;
}

export function createWorkerSecurityChannel(input: {
	launchRecord?: WorkerLaunchRecord;
	authorizeWorker?: WorkerAuthorizationHandler;
	syncWorkerPolicy?: WorkerPolicySyncHandler;
	getCtx?: () => ExtensionContext | undefined;
	isShuttingDown?: () => boolean;
	isCancelled: () => boolean;
	writeStdin: (payload: Record<string, unknown>) => boolean | void;
	setAuthorizationDenied: (denied: boolean) => void;
	setPolicyRejection: (rejection: RunFailureMetadata["policyRejection"]) => void;
}): WorkerSecurityChannel {
	const options = input;
	let trustedLaunch: WorkerLaunchRecord | undefined;
	let launchRecordFailure: string | undefined;
	const forwardedOnceGrantIds = new Set<string>();
	if (options.launchRecord !== undefined) {
		try {
			trustedLaunch = normalizeWorkerLaunchRecord(options.launchRecord);
		} catch (error) {
			launchRecordFailure = error instanceof Error ? error.message : String(error);
		}
	}
	const writeStdin = (payload: Record<string, unknown>): void => {
		input.writeStdin(payload);
	};

	const writeWorkerAuthorizationResponse = (id: string, response: WorkerAuthorizationResponse): void => {
		if (!id) return;
		input.setAuthorizationDenied(response.allowed !== true);
		writeStdin({ type: "extension_ui_response", id, value: serializeWorkerAuthorizationResponse(response) });
	};

	const writeWorkerPolicySyncResponse = (id: string, response: WorkerPolicyDecision): void => {
		if (!id) return;
		input.setPolicyRejection(response.ok === true ? undefined : response.rejection);
		writeStdin({ type: "extension_ui_response", id, value: serializeWorkerPolicySyncResponse(response) });
	};

	const denyWorkerAuthorization = (id: string, reason: string): void => {
		writeWorkerAuthorizationResponse(id, {
			allowed: false,
			reason: redactSecrets(reason).slice(0, 512),
		});
	};

	const handleProtectedWorkerAuthorization = async (
		id: string,
		method: string,
		rawTitle: string,
	): Promise<void> => {
		if (method !== "select") {
			denyWorkerAuthorization(id, "Worker authorization channel rejected an unsupported request method.");
			return;
		}
		if (input.isCancelled() || (options.isShuttingDown?.() ?? false)) {
			denyWorkerAuthorization(id, "Worker authorization channel unavailable: connection closed.");
			return;
		}
		if (!trustedLaunch) {
			denyWorkerAuthorization(
				id,
				launchRecordFailure
					? "Worker authorization channel unavailable: trusted launch record is invalid."
					: "Worker authorization channel unavailable: no trusted launch record is connected.",
			);
			return;
		}
		if (typeof options.authorizeWorker !== "function") {
			denyWorkerAuthorization(
				id,
				"Worker authorization channel unavailable: no parent authorization channel is connected.",
			);
			return;
		}
		const parsed = parseWorkerAuthorizationTitle(rawTitle);
		if (!parsed.ok) {
			denyWorkerAuthorization(id, `Worker authorization request rejected: ${parsed.reason}`);
			return;
		}
		const validation = validateWorkerAuthorizationRequest(parsed.request, trustedLaunch);
		if (!validation.ok || !validation.request || !validation.requestedCapabilities) {
			denyWorkerAuthorization(id, `Worker grant denied: ${validation.reason ?? "scope validation failed"}.`);
			return;
		}
		const request = bindRequestToLaunch(validation.request, trustedLaunch);
		const requestedCapabilities = validation.requestedCapabilities;
		const prompt = formatWorkerAuthorizationPrompt(request, trustedLaunch, requestedCapabilities);
		let decision: WorkerAuthorizationDecision;
		try {
			decision = await options.authorizeWorker(
				{
					request,
					launch: trustedLaunch,
					requestedCapabilities,
					prompt,
					options: [...WORKER_AUTHORIZATION_OPTIONS],
				},
				options.getCtx?.(),
			);
		} catch {
			denyWorkerAuthorization(id, "Worker grant denied: parent authorization channel failed closed.");
			return;
		}
		if (!decision || typeof decision !== "object" || decision.allowed !== true) {
			const reason =
				decision && typeof decision === "object" && typeof decision.reason === "string"
					? decision.reason
					: "Worker grant denied by parent authorization channel.";
			denyWorkerAuthorization(id, reason);
			return;
		}
		const duration = decision.duration;
		if (duration !== "once" && duration !== "session") {
			denyWorkerAuthorization(id, "Worker grant denied: missing exact approval duration.");
			return;
		}
		let ruleId: string | undefined;
		if (decision.ruleId !== undefined) {
			if (!isCanonicalExactId(decision.ruleId)) {
				denyWorkerAuthorization(id, "Worker grant denied: approval rule ID is not canonical.");
				return;
			}
			ruleId = decision.ruleId;
		}
		let grant;
		if (decision.grant !== undefined) {
			const checked = validateExactWorkerGrant(
				decision.grant,
				request,
				trustedLaunch,
				requestedCapabilities,
				duration,
			);
			if (!checked.ok) {
				denyWorkerAuthorization(id, `Worker grant denied: ${checked.reason}`);
				return;
			}
			grant = checked.grant;
		} else {
			if (decision.grantId !== undefined && !isCanonicalExactId(decision.grantId)) {
				denyWorkerAuthorization(id, "Worker grant denied: grant ID is not canonical.");
				return;
			}
			grant = createExactWorkerGrant(
				request,
				trustedLaunch,
				requestedCapabilities,
				duration,
				decision.grantId,
			);
		}
		if (grant.duration === "once") {
			if (forwardedOnceGrantIds.has(grant.grantId)) {
				denyWorkerAuthorization(id, "Worker grant denied: this once grant was already issued and consumed.");
				return;
			}
			forwardedOnceGrantIds.add(grant.grantId);
		}
		writeWorkerAuthorizationResponse(id, {
			allowed: true,
			duration,
			grant,
			...(ruleId ? { ruleId } : {}),
		});
	};

	const handleProtectedWorkerPolicySync = async (
		id: string,
		method: string,
		rawTitle: string,
	): Promise<void> => {
		if (method !== "select") {
			writeWorkerPolicySyncResponse(id, {
				ok: false,
				rejection: workerPolicyRejection(
					"worker-policy-invalid",
					"Worker policy sync rejected an unsupported request method.",
				),
			});
			return;
		}
		if (input.isCancelled() || (options.isShuttingDown?.() ?? false)) {
			writeWorkerPolicySyncResponse(id, {
				ok: false,
				rejection: buildUnavailableWorkerPolicyRejection(),
			});
			return;
		}
		if (!trustedLaunch) {
			writeWorkerPolicySyncResponse(id, {
				ok: false,
				rejection: workerPolicyRejection(
					"worker-policy-unavailable",
					launchRecordFailure
						? "Worker policy channel unavailable: trusted launch record is invalid; relaunch before retrying capability execution."
						: "Worker policy channel unavailable: no trusted launch record is connected; relaunch before retrying capability execution.",
				),
			});
			return;
		}
		if (typeof options.syncWorkerPolicy !== "function") {
			writeWorkerPolicySyncResponse(id, {
				ok: false,
				rejection: buildUnavailableWorkerPolicyRejection(),
			});
			return;
		}
		const parsed = parseWorkerPolicySyncTitle(rawTitle);
		if (!parsed.ok) {
			writeWorkerPolicySyncResponse(id, {
				ok: false,
				rejection: workerPolicyRejection(
					"worker-policy-invalid",
					`Worker policy sync request rejected: ${redactSecrets(parsed.reason)}.`,
				),
			});
			return;
		}
		const validation = validateWorkerPolicySyncRequest(parsed.request, trustedLaunch);
		if (!validation.ok) {
			writeWorkerPolicySyncResponse(id, {
				ok: false,
				rejection: workerPolicyRejection(
					"worker-policy-invalid",
					`Worker policy sync request rejected: ${validation.reason}. Reconnect the worker to its trusted parent policy channel.`,
				),
			});
			return;
		}
		let decision: WorkerPolicyDecision;
		try {
			decision = await options.syncWorkerPolicy(
				{ request: validation.request, launch: trustedLaunch },
				options.getCtx?.(),
			);
		} catch {
			writeWorkerPolicySyncResponse(id, {
				ok: false,
				rejection: buildUnavailableWorkerPolicyRejection(),
			});
			return;
		}
		if (!decision || typeof decision !== "object" || typeof decision.ok !== "boolean") {
			writeWorkerPolicySyncResponse(id, {
				ok: false,
				rejection: workerPolicyRejection(
					"worker-policy-invalid",
					"Worker policy sync received a malformed parent decision; resynchronize with a valid update.",
				),
			});
			return;
		}
		if (
			decision.ok &&
			decision.update &&
			typeof decision.update === "object" &&
			(decision.update.mode === undefined ||
				decision.update.mode === "auto" ||
				decision.update.mode === "plan" ||
				decision.update.mode === "implement" ||
				decision.update.mode === "review") &&
			(decision.update.modeSource === undefined ||
				decision.update.modeSource === "explicit" ||
				decision.update.modeSource === "inferred" ||
				decision.update.modeSource === "none")
		) {
			const normalizedUpdate = normalizeWorkerPolicyModeUpdate(decision.update, {
				mode: trustedLaunch.mode,
				modeSource: trustedLaunch.modeSource,
				role: trustedLaunch.role,
			});
			decision = { ...decision, update: normalizedUpdate };
			if (normalizedUpdate.mode !== undefined && normalizedUpdate.modeSource !== undefined) {
				trustedLaunch = {
					...trustedLaunch,
					mode: normalizedUpdate.mode,
					modeSource: normalizedUpdate.modeSource,
				};
			}
		}
		writeWorkerPolicySyncResponse(id, decision);
	};

	return {
		handleProtectedWorkerAuthorization,
		handleProtectedWorkerPolicySync,
	};
}
