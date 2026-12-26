/**
 * Typed skill eligibility selection for UCE-11.
 *
 * Skill descriptors and their bodies are not authorization inputs. This module
 * has no capability-registry or grant dependency; user-only skills are reported
 * as locked and are never returned as loaded, including by explicit reference.
 */

import type { AuthorizationContext, ExactId } from "./authorization.ts";

export const SKILL_SELECTION_CONTRACT_VERSION = 1 as const;

export type SkillInvocation = "agent-loadable" | "user-only";
export type SkillIntent = "implementation" | "review" | "research";

export interface SkillEligibility {
	/** Undefined means unrestricted; an explicit empty array matches nothing. */
	modes?: readonly AuthorizationContext["mode"][];
	roles?: readonly ExactId[];
	repoIds?: readonly ExactId[];
}

export interface SkillTrigger extends SkillEligibility {
	on: SkillIntent | "always";
}

export interface SkillDescriptor {
	id: ExactId;
	/** Exact SKILL.md path mounted by the production worker launcher. */
	path?: ExactId;
	invocation: SkillInvocation;
	triggers: readonly SkillTrigger[];
	eligibility: SkillEligibility;
	roleDefaultFor: readonly ExactId[];
	body: string;
}

export interface SkillSelectionContext {
	mode: AuthorizationContext["mode"];
	role: ExactId;
	repoId: ExactId;
	intent?: SkillIntent;
}

export interface SkillSelectionOptions {
	includeAutomatic?: boolean;
	includeRoleDefaults?: boolean;
	agentReference?: ExactId;
}

export interface SkillReferenceRejection {
	skillId: ExactId;
	code: "unknown" | "ineligible" | "user-only";
	remedy: string;
}

export interface SkillSelectionResult {
	contractVersion: typeof SKILL_SELECTION_CONTRACT_VERSION;
	loadedSkills: readonly SkillDescriptor[];
	automaticSkillIds: readonly ExactId[];
	roleDefaultSkillIds: readonly ExactId[];
	lockedUserOnlySkillIds: readonly ExactId[];
	referencedSkillId?: ExactId;
	rejectedReferences: readonly SkillReferenceRejection[];
}

const MODES: ReadonlySet<string> = new Set(["auto", "plan", "implement", "review"]);
const INTENTS: ReadonlySet<string> = new Set(["implementation", "review", "research"]);

function clone<T>(value: T): T {
	return structuredClone(value);
}

function exactId(value: unknown, label: string): ExactId {
	if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a non-empty exact ID`);
	if (value.length > 512 || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error(`${label} is not canonical`);
	return value;
}

function exactArray(value: unknown, label: string): string[] {
	if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
	return [...new Set(value.map((entry) => exactId(entry, label)))].sort();
}

function modes(value: unknown, label: string): AuthorizationContext["mode"][] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
	const normalized = exactArray(value, label);
	for (const mode of normalized) {
		if (!MODES.has(mode)) throw new Error(`${label} contains an invalid mode`);
	}
	return normalized as AuthorizationContext["mode"][];
}

function eligibility(value: SkillEligibility, label: string): SkillEligibility {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
	return {
		...(value.modes !== undefined ? { modes: modes(value.modes, `${label}.modes`) } : {}),
		...(value.roles !== undefined ? { roles: exactArray(value.roles, `${label}.roles`) } : {}),
		...(value.repoIds !== undefined ? { repoIds: exactArray(value.repoIds, `${label}.repoIds`) } : {}),
	};
}

function normalizeDescriptor(descriptor: SkillDescriptor): SkillDescriptor {
	if (descriptor.invocation !== "agent-loadable" && descriptor.invocation !== "user-only") {
		throw new Error(`Skill ${descriptor.id} has an invalid invocation class`);
	}
	if (typeof descriptor.body !== "string") throw new Error(`Skill ${descriptor.id} body must be text`);
	if (!Array.isArray(descriptor.triggers)) throw new Error(`Skill ${descriptor.id} triggers must be an array`);
	const triggers = descriptor.triggers.map((trigger, index) => {
		if (trigger.on !== "always" && !INTENTS.has(trigger.on)) {
			throw new Error(`Skill ${descriptor.id} trigger ${index} is invalid`);
		}
		return {
			on: trigger.on,
			...eligibility(trigger, `skill ${descriptor.id} trigger ${index}`),
		};
	});
	triggers.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
	return {
		id: exactId(descriptor.id, "skill ID"),
		...(descriptor.path !== undefined ? { path: exactId(descriptor.path, "skill path") } : {}),
		invocation: descriptor.invocation,
		triggers,
		eligibility: eligibility(descriptor.eligibility, `skill ${descriptor.id} eligibility`),
		roleDefaultFor: exactArray(descriptor.roleDefaultFor, `skill ${descriptor.id} roleDefaultFor`),
		body: descriptor.body,
	};
}

function matchesEligibility(restriction: SkillEligibility, context: SkillSelectionContext): boolean {
	if (restriction.modes !== undefined && !restriction.modes.includes(context.mode)) return false;
	if (restriction.roles !== undefined && !restriction.roles.includes(context.role)) return false;
	if (restriction.repoIds !== undefined && !restriction.repoIds.includes(context.repoId)) return false;
	return true;
}

function matchesTrigger(trigger: SkillTrigger, context: SkillSelectionContext): boolean {
	if (trigger.on !== "always" && trigger.on !== context.intent) return false;
	return matchesEligibility(trigger, context);
}

function validateContext(context: SkillSelectionContext): SkillSelectionContext {
	if (!context || !MODES.has(context.mode)) throw new Error("Skill selection mode is invalid");
	if (context.intent !== undefined && !INTENTS.has(context.intent)) throw new Error("Skill selection intent is invalid");
	return {
		mode: context.mode,
		role: exactId(context.role, "skill selection role"),
		repoId: exactId(context.repoId, "skill selection repo"),
		...(context.intent ? { intent: context.intent } : {}),
	};
}

export class SkillRegistry {
	private readonly descriptors = new Map<ExactId, SkillDescriptor>();
	private version = 0;

	get catalogVersion(): number {
		return this.version;
	}

	registerSkill(descriptor: SkillDescriptor): void {
		const normalized = normalizeDescriptor(descriptor);
		const existing = this.descriptors.get(normalized.id);
		if (existing) {
			if (JSON.stringify(existing) === JSON.stringify(normalized)) return;
			throw new Error(`Conflicting skill descriptor for ${normalized.id}`);
		}
		this.descriptors.set(normalized.id, clone(normalized));
		this.version += 1;
	}

	getSkill(id: ExactId): SkillDescriptor | undefined {
		const descriptor = this.descriptors.get(id);
		return descriptor ? clone(descriptor) : undefined;
	}

	selectSkills(context: SkillSelectionContext, options: SkillSelectionOptions = {}): SkillSelectionResult {
		const selectedContext = validateContext(context);
		const includeAutomatic = options.includeAutomatic ?? true;
		const includeRoleDefaults = options.includeRoleDefaults ?? true;
		const loaded = new Map<ExactId, SkillDescriptor>();
		const automatic = new Set<ExactId>();
		const roleDefaults = new Set<ExactId>();
		const locked = new Set<ExactId>();
		const rejectedReferences: SkillReferenceRejection[] = [];

		for (const descriptor of [...this.descriptors.values()].sort((left, right) => left.id.localeCompare(right.id))) {
			if (!matchesEligibility(descriptor.eligibility, selectedContext)) continue;
			if (includeAutomatic && descriptor.triggers.some((trigger) => matchesTrigger(trigger, selectedContext))) {
				if (descriptor.invocation === "user-only") {
					locked.add(descriptor.id);
				} else {
					automatic.add(descriptor.id);
					loaded.set(descriptor.id, descriptor);
				}
			}
			if (
				includeRoleDefaults &&
				descriptor.invocation === "agent-loadable" &&
				descriptor.roleDefaultFor.includes(selectedContext.role)
			) {
				roleDefaults.add(descriptor.id);
				loaded.set(descriptor.id, descriptor);
			}
		}

		let referencedSkillId: ExactId | undefined;
		if (options.agentReference !== undefined) {
			referencedSkillId = exactId(options.agentReference, "agent skill reference");
			const descriptor = this.descriptors.get(referencedSkillId);
			if (!descriptor) {
				rejectedReferences.push({
					skillId: referencedSkillId,
					code: "unknown",
					remedy: "Register the exact skill before referencing it.",
				});
			} else if (!matchesEligibility(descriptor.eligibility, selectedContext)) {
				rejectedReferences.push({
					skillId: referencedSkillId,
					code: "ineligible",
					remedy: "Choose a skill eligible for this exact mode, role, and repo.",
				});
			} else if (descriptor.invocation === "user-only") {
				locked.add(descriptor.id);
				rejectedReferences.push({
					skillId: referencedSkillId,
					code: "user-only",
					remedy: `Ask the user to invoke /skill:${referencedSkillId}; agents cannot activate user-only skills.`,
				});
			} else {
				loaded.set(descriptor.id, descriptor);
			}
		}

		return {
			contractVersion: SKILL_SELECTION_CONTRACT_VERSION,
			loadedSkills: [...loaded.values()].sort((left, right) => left.id.localeCompare(right.id)).map(clone),
			automaticSkillIds: [...automatic].sort(),
			roleDefaultSkillIds: [...roleDefaults].sort(),
			lockedUserOnlySkillIds: [...locked].sort(),
			...(referencedSkillId ? { referencedSkillId } : {}),
			rejectedReferences: clone(rejectedReferences),
		};
	}
}

export function createSkillRegistry(): SkillRegistry {
	return new SkillRegistry();
}
