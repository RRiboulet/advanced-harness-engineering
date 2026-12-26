/**
 * Explicit user-owned skill workflow activation for UCE-12.
 *
 * History is reconstructable for audit and explicit resumption, never as
 * current authority. Only one current workflow unlocks its named skill; other
 * skills and workflows stay locked. The policy input adapter supplies the
 * event source and persists each returned transition through pi.appendEntry.
 */

import { randomUUID } from "node:crypto";

import { isCanonicalExactId, type ExactId } from "./capability-registry.ts";

export const SKILL_WORKFLOW_CONTRACT_VERSION = 1 as const;
export const POLICY_SKILL_WORKFLOW_ENTRY_TYPE = "orchestrator-policy-skill-workflow";
export const LEGACY_POLICY_SKILL_UNLOCK_ENTRY_TYPE = "orchestrator-policy-skill-unlock";

export type SkillWorkflowState = "active" | "completed" | "abandoned";
export type SkillWorkflowAction = "activate" | "resume" | "complete" | "abandon";

export interface SkillActivation {
	skillId: ExactId;
	workflowId: ExactId;
	state: SkillWorkflowState;
	activatedBy: "user";
}

export interface SkillWorkflowRecord extends SkillActivation {
	version: typeof SKILL_WORKFLOW_CONTRACT_VERSION;
	action: SkillWorkflowAction;
	at: number;
}

export interface SkillWorkflowRejection {
	code: "agent-activation-denied" | "invalid-skill" | "invalid-workflow" | "unknown-workflow" | "workflow-skill-mismatch" | "workflow-not-active";
	remedy: string;
}

export interface SkillWorkflowTransition {
	changed: boolean;
	activation?: SkillActivation;
	record?: SkillWorkflowRecord;
	rejection?: SkillWorkflowRejection;
}

export type SkillWorkflowCommit = (record: SkillWorkflowRecord) => void;

export interface SkillWorkflowStoreOptions {
	createWorkflowId?: () => string;
	now?: () => number;
}

export type SkillWorkflowCommand =
	| { type: "status" }
	| { type: "resume" | "complete" | "abandon"; skillId: ExactId; workflowId: ExactId }
	| { type: "invalid"; remedy: string };

function clone<T>(value: T): T {
	return structuredClone(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validSkillId(value: unknown): value is ExactId {
	return typeof value === "string" && value.length <= 64 && /^[a-z0-9][a-z0-9-]*$/u.test(value);
}

function validWorkflowId(value: unknown): value is ExactId {
	return isCanonicalExactId(value) && value.startsWith("workflow:") && value.length > "workflow:".length;
}

export function isExplicitSkillUserSource(source: unknown): source is "interactive" | "rpc" {
	return source === "interactive" || source === "rpc";
}

function publicActivation(record: SkillActivation): SkillActivation {
	return {
		skillId: record.skillId,
		workflowId: record.workflowId,
		state: record.state,
		activatedBy: "user",
	};
}

function expectedState(action: SkillWorkflowAction): SkillWorkflowState {
	if (action === "complete") return "completed";
	if (action === "abandon") return "abandoned";
	return "active";
}

function parseRecord(entry: unknown): SkillWorkflowRecord | null {
	if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== POLICY_SKILL_WORKFLOW_ENTRY_TYPE) {
		return null;
	}
	const data = entry.data;
	if (!isRecord(data) || data.version !== SKILL_WORKFLOW_CONTRACT_VERSION) return null;
	if (
		data.action !== "activate" &&
		data.action !== "resume" &&
		data.action !== "complete" &&
		data.action !== "abandon"
	) {
		return null;
	}
	if (!validSkillId(data.skillId) || !validWorkflowId(data.workflowId)) return null;
	if (data.activatedBy !== "user" || data.state !== expectedState(data.action)) return null;
	if (typeof data.at !== "number" || !Number.isFinite(data.at) || data.at < 0) return null;
	return {
		version: SKILL_WORKFLOW_CONTRACT_VERSION,
		action: data.action,
		skillId: data.skillId,
		workflowId: data.workflowId,
		state: data.state,
		activatedBy: "user",
		at: data.at,
	};
}

/** Latest valid workflow records are audit/resume inputs, never active authority. */
export function reconstructSkillWorkflows(branch: readonly unknown[]): SkillWorkflowRecord[] {
	const latest = new Map<ExactId, SkillWorkflowRecord>();
	if (!Array.isArray(branch)) return [];
	for (const entry of branch) {
		const record = parseRecord(entry);
		if (record) latest.set(record.workflowId, record);
	}
	return [...latest.values()]
		.sort((left, right) => left.at - right.at || left.workflowId.localeCompare(right.workflowId))
		.map(clone);
}

export function parseSkillWorkflowCommand(text: unknown): SkillWorkflowCommand | null {
	if (typeof text !== "string") return null;
	const trimmed = text.trim();
	if (!/^\/skill-workflow(?=\s|$)/u.test(trimmed)) return null;
	const parts = trimmed.split(/\s+/u);
	if (parts.length === 2 && parts[1] === "status") return { type: "status" };
	const action = parts[1];
	if ((action === "resume" || action === "complete" || action === "abandon") && parts.length === 4) {
		const skillId = parts[2];
		const workflowId = parts[3];
		if (!validSkillId(skillId) || !validWorkflowId(workflowId)) {
			return {
				type: "invalid",
				remedy: "Name one exact lowercase skill and its exact workflow: ID; no authority changed.",
			};
		}
		return { type: action, skillId, workflowId };
	}
	return {
		type: "invalid",
		remedy:
			"Use /skill-workflow status, or /skill-workflow resume|complete|abandon <skill> <workflow:ID>; no authority changed.",
	};
}

export class SkillWorkflowStore {
	private readonly createWorkflowId: () => string;
	private readonly now: () => number;
	private records = new Map<ExactId, SkillWorkflowRecord>();
	private currentWorkflowId: ExactId | undefined;

	constructor(options: SkillWorkflowStoreOptions = {}) {
		this.createWorkflowId = options.createWorkflowId ?? (() => `workflow:${randomUUID()}`);
		this.now = options.now ?? Date.now;
	}

	/** Rebuild audit/resume knowledge but deliberately grant no current activation. */
	reconstruct(branch: readonly unknown[]): void {
		this.records = new Map(reconstructSkillWorkflows(branch).map((record) => [record.workflowId, record]));
		this.currentWorkflowId = undefined;
	}

	getUnlockedSkills(): Set<string> {
		const current = this.getCurrentSkillWorkflow();
		return current ? new Set([current.skillId]) : new Set();
	}

	getCurrentSkillWorkflow(): SkillActivation | undefined {
		const current = this.currentWorkflowId ? this.records.get(this.currentWorkflowId) : undefined;
		return current?.state === "active" ? clone(publicActivation(current)) : undefined;
	}

	getSkillWorkflows(): SkillActivation[] {
		return [...this.records.values()]
			.sort((left, right) => left.skillId.localeCompare(right.skillId) || left.workflowId.localeCompare(right.workflowId))
			.map((record) => clone(publicActivation(record)));
	}

	activate(skillId: string, source: unknown, commit?: SkillWorkflowCommit): SkillWorkflowTransition {
		const denied = this.denyUser(source);
		if (denied) return denied;
		if (!validSkillId(skillId)) return this.reject("invalid-skill", "Invoke one exact existing user-only skill by name.");
		const existing = [...this.records.values()]
			.reverse()
			.find((record) => record.skillId === skillId && record.state === "active");
		if (existing) {
			if (existing.workflowId === this.currentWorkflowId) {
				return { changed: false, activation: clone(publicActivation(existing)) };
			}
			return this.apply(
				this.record("resume", existing.skillId, existing.workflowId),
				commit,
				(record) => {
					this.records.set(record.workflowId, record);
					this.currentWorkflowId = record.workflowId;
				},
			);
		}
		let workflowId = this.createWorkflowId();
		for (let attempts = 0; this.records.has(workflowId) && attempts < 100; attempts += 1) {
			workflowId = this.createWorkflowId();
		}
		if (!validWorkflowId(workflowId) || this.records.has(workflowId)) {
			throw new Error("skill workflow ID generator did not produce a unique canonical workflow: ID");
		}
		return this.apply(this.record("activate", skillId, workflowId), commit, (record) => {
			this.records.set(record.workflowId, record);
			this.currentWorkflowId = record.workflowId;
		});
	}

	resume(skillId: string, workflowId: string, source: unknown, commit?: SkillWorkflowCommit): SkillWorkflowTransition {
		const denied = this.denyUser(source);
		if (denied) return denied;
		const existing = this.exactActive(skillId, workflowId);
		if (existing.rejection) return { changed: false, rejection: existing.rejection };
		const record = existing.record!;
		if (record.workflowId === this.currentWorkflowId) {
			return { changed: false, activation: clone(publicActivation(record)) };
		}
		return this.apply(this.record("resume", skillId, workflowId), commit, (next) => {
			this.records.set(next.workflowId, next);
			this.currentWorkflowId = next.workflowId;
		});
	}

	complete(skillId: string, workflowId: string, source: unknown, commit?: SkillWorkflowCommit): SkillWorkflowTransition {
		return this.terminate("complete", skillId, workflowId, source, commit);
	}

	abandon(skillId: string, workflowId: string, source: unknown, commit?: SkillWorkflowCommit): SkillWorkflowTransition {
		return this.terminate("abandon", skillId, workflowId, source, commit);
	}

	private terminate(
		action: "complete" | "abandon",
		skillId: string,
		workflowId: string,
		source: unknown,
		commit?: SkillWorkflowCommit,
	): SkillWorkflowTransition {
		const denied = this.denyUser(source);
		if (denied) return denied;
		const existing = this.exactActive(skillId, workflowId);
		if (existing.rejection) return { changed: false, rejection: existing.rejection };
		return this.apply(this.record(action, skillId, workflowId), commit, (record) => {
			this.records.set(record.workflowId, record);
			if (this.currentWorkflowId === record.workflowId) this.currentWorkflowId = undefined;
		});
	}

	private exactActive(
		skillId: string,
		workflowId: string,
	): { record?: SkillWorkflowRecord; rejection?: SkillWorkflowRejection } {
		if (!validSkillId(skillId)) return { rejection: { code: "invalid-skill", remedy: "Name one exact lowercase skill." } };
		if (!validWorkflowId(workflowId)) {
			return { rejection: { code: "invalid-workflow", remedy: "Name the exact workflow: ID shown by /skill-workflow status." } };
		}
		const record = this.records.get(workflowId);
		if (!record) {
			return {
				rejection: {
					code: "unknown-workflow",
					remedy: "Invoke /skill:<name> as the user to start a new workflow, or check /skill-workflow status.",
				},
			};
		}
		if (record.skillId !== skillId) {
			return {
				rejection: {
					code: "workflow-skill-mismatch",
					remedy: "The named skill and workflow ID do not belong together; no authority changed.",
				},
			};
		}
		if (record.state !== "active") {
			return {
				rejection: {
					code: "workflow-not-active",
					remedy: `Workflow ${workflowId} is ${record.state}; ask the user to invoke /skill:${skillId} for a new workflow.`,
				},
			};
		}
		return { record };
	}

	private denyUser(source: unknown): SkillWorkflowTransition | undefined {
		if (isExplicitSkillUserSource(source)) return undefined;
		return {
			changed: false,
			rejection: {
				code: "agent-activation-denied",
				remedy: "Skill workflow activation, resumption, completion, and abandonment require explicit user input.",
			},
		};
	}

	private reject(code: SkillWorkflowRejection["code"], remedy: string): SkillWorkflowTransition {
		return { changed: false, rejection: { code, remedy } };
	}

	private record(action: SkillWorkflowAction, skillId: ExactId, workflowId: ExactId): SkillWorkflowRecord {
		return {
			version: SKILL_WORKFLOW_CONTRACT_VERSION,
			action,
			skillId,
			workflowId,
			state: expectedState(action),
			activatedBy: "user",
			at: this.now(),
		};
	}

	private apply(
		record: SkillWorkflowRecord,
		commit: SkillWorkflowCommit | undefined,
		apply: (record: SkillWorkflowRecord) => void,
	): SkillWorkflowTransition {
		// Persist first: a failed audit append cannot leave unaudited active authority.
		commit?.(clone(record));
		apply(record);
		return { changed: true, activation: clone(publicActivation(record)), record: clone(record) };
	}
}
