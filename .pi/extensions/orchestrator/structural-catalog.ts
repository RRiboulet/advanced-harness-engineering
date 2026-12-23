/**
 * Deterministic structural capability catalog for UCE-14.
 *
 * The catalog is built once at parent/worker initialization from typed
 * descriptors plus the initialized actor's role and integration/tool
 * availability. Entries are ordered and serialized canonically so identical
 * initializations produce byte-identical model input. Structurally
 * inaccessible entries are absent from the model-facing serialization but are
 * retained in the user-only hidden view with a reason and activation remedy.
 *
 * Temporary denies/grants never mutate this structure and never reveal a
 * hidden entry; they travel as context deltas and are enforced at runtime.
 * Only a genuine structural availability change increments the structure
 * version and requests a recorded `catalog-structure-version-change` rebuild.
 *
 * This module is deliberately pure and side-effect free at import time.
 */

import { createHash } from "node:crypto";

import type {
	CapabilityCatalogSnapshot,
	CapabilityDescriptor,
	IntegrationDescriptor,
	OperationClass,
	ToolDescriptor,
	ExactId,
} from "./capability-registry.ts";
import type {
	ContextDeltaEmitter,
	ContextDeltaInput,
	ContextDeltaRuntime,
	ContextRebuildRecord,
} from "./context-delta.ts";

export const STRUCTURAL_CATALOG_CONTRACT_VERSION = 1 as const;
export const STRUCTURAL_CATALOG_REBUILD_REASON = "catalog-structure-version-change" as const;

export type StructuralHiddenReason =
	| "integration-disabled"
	| "integration-unknown"
	| "role-ceiling"
	| "actor-loadout";

export type RoleOperationCeiling = "read-only" | "ordinary" | "sensitive";

/** Exact read-only tool ceiling used by existing read-only worker roles. */
export const STRUCTURAL_READ_ONLY_TOOLS: readonly ExactId[] = [
	"read",
	"grep",
	"find",
	"ls",
	"bash",
] as const;

const READ_ONLY_ROLES: ReadonlySet<string> = new Set([
	"explore",
	"research",
	"oracle",
	"reviewer",
	"security-reviewer",
]);

export interface StructuralCatalogInput {
	actor: "parent" | "worker";
	role: ExactId;
	roleOperationCeiling?: RoleOperationCeiling;
	/** Explicit role-scoped structural tool ceiling. Defaults from read-only role names. */
	roleTools?: readonly ExactId[];
	catalog: CapabilityCatalogSnapshot;
	/**
	 * Allowlisted integration IDs available at initialization. When omitted,
	 * every integration in `catalog` is treated as available.
	 */
	availableIntegrations?: readonly ExactId[];
	/**
	 * Allowlisted tool IDs available at initialization. For workers an omitted
	 * value means no tools (an explicit launch loadout is required); for parents
	 * it means every tool in the available integrations.
	 */
	availableTools?: readonly ExactId[];
	/**
	 * Tool IDs observed from the host at initialization. Tools absent from the
	 * registry become deterministic local/unknown descriptors only when the
	 * actor loadout makes them structurally available.
	 */
	observedTools?: readonly ExactId[];
	/** Deterministic tool schema data keyed by tool ID. */
	toolSchemas?: Readonly<Record<ExactId, unknown>>;
	/** Starting structure version; defaults to 1. */
	structureVersion?: number;
}

export interface StructuralCatalogEntry {
	integrationId: ExactId;
	toolId: ExactId;
	capabilityIds: readonly ExactId[];
	defaultClass: OperationClass;
	schema: unknown;
	activation: string;
}

export interface StructuralCatalogHiddenEntry {
	kind: "integration" | "tool";
	id: ExactId;
	integrationId?: ExactId;
	reasonCode: StructuralHiddenReason;
	reason: string;
	activation: string;
	remedy: string;
}

export interface StructuralCatalog {
	contractVersion: typeof STRUCTURAL_CATALOG_CONTRACT_VERSION;
	actor: "parent" | "worker";
	role: ExactId;
	roleOperationCeiling?: RoleOperationCeiling;
	structureVersion: number;
	/** Registry snapshot version this structure was derived from (provenance only). */
	sourceCatalogVersion: number;
	entries: readonly StructuralCatalogEntry[];
	hidden: readonly StructuralCatalogHiddenEntry[];
	/** Canonical model-facing tool catalog bytes (entries only). */
	serialized: string;
	sha256: string;
	/** Full typed registry snapshot with observed tools synthesized. */
	catalog: CapabilityCatalogSnapshot;
	/** Normalized initialization inputs used by deterministic refreshes. */
	input: StructuralCatalogInput;
}

export interface StructuralCatalogRefresh {
	changed: boolean;
	catalog: StructuralCatalog;
	previousStructureVersion: number;
	structureVersion: number;
	rebuildReason?: typeof STRUCTURAL_CATALOG_REBUILD_REASON;
}

export interface StructuralRejection {
	ruleId: ExactId;
	code: ExactId;
	source: "permission" | "role" | "mode" | "workflow" | "integration" | "host" | "worker";
	decidedBy: "session" | "repo" | "global" | "default" | "integration";
	retryable: false;
	remedy: string;
	equivalenceKey: ExactId;
}

export interface StructuralRequest {
	toolId: ExactId;
	integrationId?: ExactId;
	capabilityId?: ExactId;
}

export interface StructuralDecision {
	known: boolean;
	visible: boolean;
	allowed: boolean;
	reasonCode?: StructuralHiddenReason;
	hidden?: StructuralCatalogHiddenEntry;
	rejection?: StructuralRejection;
}

export interface TemporaryCatalogRestrictionInput {
	effect: "deny" | "grant";
	scope: "session" | "repo" | "global";
	toolId?: ExactId;
	integrationId?: ExactId;
	capabilityId?: ExactId;
	ruleId?: ExactId;
	deltaId?: ExactId;
	/** Defaults to the catalog's current structure version. */
	structureVersion?: number;
}

export interface TemporaryCatalogRestrictionResult {
	catalog: StructuralCatalog;
	catalogUnchanged: true;
	delta: ContextDeltaInput;
	published: boolean;
	visible: boolean;
	structural: StructuralDecision | null;
}

function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function byId<T extends { id: string }>(left: T, right: T): number {
	return compareText(left.id, right.id);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalize(value: unknown, seen = new Set<object>()): unknown {
	if (value === null) return null;
	if (typeof value !== "object") {
		if (typeof value === "number") return Number.isFinite(value) ? value : null;
		if (typeof value === "bigint") return value.toString();
		if (typeof value === "undefined" || typeof value === "function" || typeof value === "symbol") return null;
		return value;
	}
	if (seen.has(value)) return "[circular]";
	seen.add(value);
	try {
		if (Array.isArray(value)) return value.map((item) => canonicalize(item, seen));
		const output: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).sort(compareText)) {
			const item = (value as Record<string, unknown>)[key];
			if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
			output[key] = canonicalize(item, seen);
		}
		return output;
	} finally {
		seen.delete(value);
	}
}

export function canonicalStructuralJson(value: unknown): string {
	return JSON.stringify(canonicalize(value));
}

function cloneCanonical<T>(value: T): T {
	return JSON.parse(canonicalStructuralJson(value)) as T;
}

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function sortedUniqueIds(values: readonly string[] | undefined): ExactId[] | undefined {
	if (values === undefined) return undefined;
	return [...new Set(values.filter((value) => typeof value === "string" && value.length > 0))].sort(compareText);
}

function normalizeSnapshot(snapshot: CapabilityCatalogSnapshot): CapabilityCatalogSnapshot {
	return {
		catalogVersion: Number.isSafeInteger(snapshot.catalogVersion) && snapshot.catalogVersion >= 0 ? snapshot.catalogVersion : 0,
		capabilities: [...snapshot.capabilities].map((item) => structuredClone(item)).sort(byId),
		tools: [...snapshot.tools].map((item) => structuredClone(item)).sort(byId),
		integrations: [...snapshot.integrations].map((item) => structuredClone(item)).sort(byId),
		repos: [...snapshot.repos].map((item) => structuredClone(item)).sort(byId),
		classifications: [...snapshot.classifications]
			.map((item) => structuredClone(item))
			.sort(
				(left, right) =>
					compareText(left.operation, right.operation) ||
					compareText(left.source, right.source) ||
					compareText(left.equivalenceKey, right.equivalenceKey),
			),
	};
}

function synthesizeObservedTools(
	catalog: CapabilityCatalogSnapshot,
	observedTools: readonly ExactId[] | undefined,
): CapabilityCatalogSnapshot {
	if (!observedTools || observedTools.length === 0) return catalog;
	const tools = new Map(catalog.tools.map((tool) => [tool.id, tool]));
	const integrations = new Map(catalog.integrations.map((integration) => [integration.id, structuredClone(integration)]));
	let changed = false;
	for (const id of sortedUniqueIds(observedTools) ?? []) {
		if (tools.has(id)) continue;
		const local = integrations.get("local");
		const synthetic: ToolDescriptor = {
			id,
			integrationId: local ? "local" : "unknown",
			defaultClass: "unknown",
			activation: `Use the exact ${id} operation within its initialized role and repository scope.`,
		};
		tools.set(id, synthetic);
		if (local) {
			const localTools = new Set(local.tools);
			localTools.add(id);
			local.tools = [...localTools].sort(compareText);
		}
		changed = true;
	}
	if (!changed) return catalog;
	return {
		...catalog,
		tools: [...tools.values()].sort(byId),
		integrations: [...integrations.values()].sort(byId),
	};
}

function capabilityIdsByTool(capabilities: readonly CapabilityDescriptor[]): Map<string, ExactId[]> {
	const byTool = new Map<string, Set<string>>();
	for (const capability of capabilities) {
		for (const toolId of capability.tools) {
			let set = byTool.get(toolId);
			if (!set) {
				set = new Set();
				byTool.set(toolId, set);
			}
			set.add(capability.id);
		}
	}
	return new Map(
		[...byTool.entries()].map(([toolId, set]) => [toolId, [...set].sort(compareText)]),
	);
}

function roleCeilingTools(input: StructuralCatalogInput): ReadonlySet<ExactId> | undefined {
	if (input.roleTools !== undefined) return new Set(input.roleTools);
	if (input.roleOperationCeiling === "read-only" || READ_ONLY_ROLES.has(input.role.toLowerCase())) {
		return new Set(STRUCTURAL_READ_ONLY_TOOLS);
	}
	return undefined;
}

function reasonForHiddenTool(options: {
	actor: "parent" | "worker";
	role: ExactId;
	roleOperationCeiling?: RoleOperationCeiling;
	tool: ToolDescriptor;
	integration: IntegrationDescriptor | undefined;
	integrationAvailable: boolean;
	roleTools: ReadonlySet<ExactId> | undefined;
	toolAvailable: boolean;
}): { reasonCode: StructuralHiddenReason; reason: string; activation: string; remedy: string } | null {
	const { actor, role, tool, integration, integrationAvailable, roleTools, toolAvailable } = options;
	if (!integration) {
		return {
			reasonCode: "integration-unknown",
			reason: `Tool ${tool.id} names integration ${tool.integrationId}, which is absent from the initialized catalog.`,
			activation: tool.activation,
			remedy: `Register integration ${tool.integrationId} and restart this ${actor}; a runtime grant cannot reveal an unregistered integration.`,
		};
	}
	if (!integrationAvailable) {
		return {
			reasonCode: "integration-disabled",
			reason: `Integration ${integration.id} is disabled at ${actor} initialization.`,
			activation: tool.activation,
			remedy: `${integration.activation} ${tool.activation} Enable integration "${integration.id}" in host configuration, then restart this ${actor}.`,
		};
	}
	if (roleTools && !roleTools.has(tool.id)) {
		const ceiling = options.roleOperationCeiling ?? "read-only";
		return {
			reasonCode: "role-ceiling",
			reason: `Role ${role} (${ceiling}) structurally excludes tool ${tool.id}.`,
			activation: tool.activation,
			remedy: `Launch a ${actor} with a role whose operation ceiling permits tool ${tool.id} (current role ${role} is ${ceiling}).`,
		};
	}
	if (!toolAvailable) {
		return {
			reasonCode: "actor-loadout",
			reason: `${actor} initialization loadout excludes tool ${tool.id}.`,
			activation: tool.activation,
			remedy: `Initialize a ${actor} whose exact tool loadout includes ${tool.id}; runtime grants cannot reveal structurally filtered tools.`,
		};
	}
	return null;
}

function modelSchemaFor(
	tool: ToolDescriptor,
	capabilityIds: readonly ExactId[],
	toolSchemas: Readonly<Record<ExactId, unknown>> | undefined,
): unknown {
	if (toolSchemas && Object.hasOwn(toolSchemas, tool.id)) return canonicalize(toolSchemas[tool.id]);
	return {
		name: tool.id,
		integrationId: tool.integrationId,
		defaultClass: tool.defaultClass,
		capabilities: capabilityIds,
	};
}

function serializeEntries(entries: readonly StructuralCatalogEntry[]): string {
	return canonicalStructuralJson({
		contractVersion: STRUCTURAL_CATALOG_CONTRACT_VERSION,
		tools: entries.map((entry) => ({
			name: entry.toolId,
			integrationId: entry.integrationId,
			defaultClass: entry.defaultClass,
			capabilityIds: entry.capabilityIds,
			schema: entry.schema,
		})),
	});
}

function sortedHidden(entries: readonly StructuralCatalogHiddenEntry[]): StructuralCatalogHiddenEntry[] {
	return [...entries].sort(
		(left, right) =>
			(left.kind === "integration" ? 0 : 1) - (right.kind === "integration" ? 0 : 1) ||
			compareText(left.id, right.id) ||
			compareText(left.integrationId ?? "", right.integrationId ?? "") ||
			compareText(left.reasonCode, right.reasonCode),
	);
}

export function createStructuralCatalog(input: StructuralCatalogInput): StructuralCatalog {
	if (!input || typeof input !== "object") throw new Error("Structural catalog input must be an object");
	if (input.actor !== "parent" && input.actor !== "worker") throw new Error("Structural catalog actor is invalid");
	if (typeof input.role !== "string" || !input.role.trim()) throw new Error("Structural catalog role must be non-empty");
	if (!input.catalog || typeof input.catalog !== "object") throw new Error("Structural catalog requires a typed catalog snapshot");
	const catalog = synthesizeObservedTools(
		normalizeSnapshot(input.catalog),
		sortedUniqueIds(input.observedTools),
	);
	const availableIntegrations = sortedUniqueIds(input.availableIntegrations);
	const availableTools = sortedUniqueIds(input.availableTools);
	const availableIntegrationSet = availableIntegrations ? new Set(availableIntegrations) : undefined;
	const availableToolSet = availableTools ? new Set(availableTools) : undefined;
	const roleTools = roleCeilingTools(input);
	const integrations = new Map(catalog.integrations.map((integration) => [integration.id, integration]));
	const capabilitiesByTool = capabilityIdsByTool(catalog.capabilities);
	const hidden: StructuralCatalogHiddenEntry[] = [];

	for (const integration of catalog.integrations) {
		const available = availableIntegrationSet === undefined || availableIntegrationSet.has(integration.id);
		if (available) continue;
		hidden.push({
			kind: "integration",
			id: integration.id,
			reasonCode: "integration-disabled",
			reason: `Integration ${integration.id} is disabled at ${input.actor} initialization.`,
			activation: integration.activation,
			remedy: `${integration.activation} Enable integration "${integration.id}" in host configuration, then restart this ${input.actor}.`,
		});
	}

	const entries: StructuralCatalogEntry[] = [];
	for (const tool of catalog.tools) {
		const integration = integrations.get(tool.integrationId);
		const integrationAvailable =
			integration !== undefined &&
			(availableIntegrationSet === undefined || availableIntegrationSet.has(integration.id));
		const toolAvailable =
			availableToolSet !== undefined
				? availableToolSet.has(tool.id)
				: input.actor === "worker"
					? false
					: true;
		const hiddenReason = reasonForHiddenTool({
			actor: input.actor,
			role: input.role,
			roleOperationCeiling: input.roleOperationCeiling,
			tool,
			integration,
			integrationAvailable,
			roleTools,
			toolAvailable,
		});
		if (hiddenReason) {
			hidden.push({
				kind: "tool",
				id: tool.id,
				integrationId: tool.integrationId,
				...hiddenReason,
			});
			continue;
		}
		const capabilityIds = capabilitiesByTool.get(tool.id) ?? [];
		entries.push({
			integrationId: tool.integrationId,
			toolId: tool.id,
			capabilityIds,
			defaultClass: tool.defaultClass,
			schema: modelSchemaFor(tool, capabilityIds, input.toolSchemas),
			activation: tool.activation,
		});
	}

	entries.sort(
		(left, right) =>
			compareText(left.integrationId, right.integrationId) ||
			compareText(left.toolId, right.toolId) ||
			compareText(left.capabilityIds.join(","), right.capabilityIds.join(",")),
	);
	const normalizedHidden = sortedHidden(hidden);
	const serialized = serializeEntries(entries);
	const structureVersion =
		Number.isSafeInteger(input.structureVersion) && (input.structureVersion ?? 0) >= 1
			? (input.structureVersion as number)
			: 1;
	const normalizedInput: StructuralCatalogInput = {
		actor: input.actor,
		role: input.role,
		...(input.roleOperationCeiling ? { roleOperationCeiling: input.roleOperationCeiling } : {}),
		...(input.roleTools ? { roleTools: sortedUniqueIds(input.roleTools) } : {}),
		catalog: input.catalog,
		...(input.availableIntegrations !== undefined
			? { availableIntegrations: sortedUniqueIds(input.availableIntegrations) }
			: {}),
		...(input.availableTools !== undefined ? { availableTools: sortedUniqueIds(input.availableTools) } : {}),
		...(input.observedTools !== undefined ? { observedTools: sortedUniqueIds(input.observedTools) } : {}),
		...(input.toolSchemas ? { toolSchemas: canonicalize(input.toolSchemas) as Record<string, unknown> } : {}),
		structureVersion,
	};
	return {
		contractVersion: STRUCTURAL_CATALOG_CONTRACT_VERSION,
		actor: input.actor,
		role: input.role,
		...(input.roleOperationCeiling ? { roleOperationCeiling: input.roleOperationCeiling } : {}),
		structureVersion,
		sourceCatalogVersion: catalog.catalogVersion,
		entries,
		hidden: normalizedHidden,
		serialized,
		sha256: sha256(serialized),
		catalog,
		input: normalizedInput,
	};
}

function structuralSignature(catalog: StructuralCatalog): string {
	return canonicalStructuralJson({
		actor: catalog.actor,
		role: catalog.role,
		entries: catalog.entries,
		hidden: catalog.hidden,
	});
}

export type StructuralCatalogRefreshPatch = Partial<
	Omit<StructuralCatalogInput, "actor" | "role" | "structureVersion">
>;

export function refreshStructuralCatalog(
	previous: StructuralCatalog,
	patch: StructuralCatalogRefreshPatch = {},
): StructuralCatalogRefresh {
	const baseInput: StructuralCatalogInput = {
		...previous.input,
		actor: previous.actor,
		role: previous.role,
		...(patch.roleOperationCeiling !== undefined
			? { roleOperationCeiling: patch.roleOperationCeiling }
			: {}),
		...(patch.roleTools !== undefined ? { roleTools: patch.roleTools } : {}),
		...(patch.catalog !== undefined ? { catalog: patch.catalog } : {}),
		...(patch.availableIntegrations !== undefined
			? { availableIntegrations: patch.availableIntegrations }
			: {}),
		...(patch.availableTools !== undefined ? { availableTools: patch.availableTools } : {}),
		...(patch.observedTools !== undefined ? { observedTools: patch.observedTools } : {}),
		...(patch.toolSchemas !== undefined ? { toolSchemas: patch.toolSchemas } : {}),
		structureVersion: previous.structureVersion,
	};
	const candidate = createStructuralCatalog(baseInput);
	const changed = structuralSignature(candidate) !== structuralSignature(previous);
	if (!changed) {
		return {
			changed: false,
			catalog: previous,
			previousStructureVersion: previous.structureVersion,
			structureVersion: previous.structureVersion,
		};
	}
	const nextVersion = previous.structureVersion + 1;
	const refreshed = createStructuralCatalog({ ...baseInput, structureVersion: nextVersion });
	return {
		changed: true,
		catalog: refreshed,
		previousStructureVersion: previous.structureVersion,
		structureVersion: nextVersion,
		rebuildReason: STRUCTURAL_CATALOG_REBUILD_REASON,
	};
}

export function resolveStructuralRequest(
	catalog: StructuralCatalog,
	request: StructuralRequest,
): StructuralDecision {
	const toolId = request.toolId;
	const visible = catalog.entries.find(
		(entry) =>
			entry.toolId === toolId &&
			(request.integrationId === undefined || entry.integrationId === request.integrationId) &&
			(request.capabilityId === undefined || entry.capabilityIds.includes(request.capabilityId)),
	);
	if (visible) return { known: true, visible: true, allowed: true };
	const hiddenTool = catalog.hidden.find((entry) => entry.kind === "tool" && entry.id === toolId);
	const hiddenIntegration =
		request.integrationId === undefined
			? undefined
			: catalog.hidden.find(
					(entry) => entry.kind === "integration" && entry.id === request.integrationId,
				);
	const hidden = hiddenTool ?? hiddenIntegration;
	if (!hidden) return { known: false, visible: false, allowed: true };
	const reasonCode = hidden.reasonCode;
	const code: ExactId =
		reasonCode === "role-ceiling"
			? "role-denied"
			: reasonCode === "actor-loadout"
				? catalog.actor === "worker"
					? "worker-loadout-denied"
					: "actor-loadout-denied"
				: "integration-unavailable";
	const source: StructuralRejection["source"] =
		reasonCode === "role-ceiling"
			? "role"
			: reasonCode === "actor-loadout"
				? catalog.actor === "worker"
					? "worker"
					: "integration"
				: "integration";
	const decidedBy: StructuralRejection["decidedBy"] =
		reasonCode === "integration-disabled" || reasonCode === "integration-unknown"
			? "integration"
			: "default";
	const ruleId = `catalog:${reasonCode}:${toolId}`;
	return {
		known: true,
		visible: false,
		allowed: false,
		reasonCode,
		hidden,
		rejection: {
			ruleId,
			code,
			source,
			decidedBy,
			retryable: false,
			remedy: hidden.remedy,
			equivalenceKey: `catalog:${reasonCode}:${catalog.actor}:${catalog.role}:${toolId}:${hidden.integrationId ?? hidden.id}`,
		},
	};
}

export function publishTemporaryCatalogRestriction(
	catalog: StructuralCatalog,
	input: TemporaryCatalogRestrictionInput,
	emit?: ContextDeltaEmitter,
): TemporaryCatalogRestrictionResult {
	if (input.effect !== "deny" && input.effect !== "grant") {
		throw new Error("temporary catalog restriction effect must be deny or grant");
	}
	if (input.scope !== "session" && input.scope !== "repo" && input.scope !== "global") {
		throw new Error("temporary catalog restriction scope is invalid");
	}
	if (!input.toolId && !input.integrationId && !input.capabilityId) {
		throw new Error("temporary catalog restriction requires an exact tool, integration, or capability ID");
	}
	const target = input.toolId ?? input.capabilityId ?? input.integrationId ?? "unknown";
	const deltaId =
		input.deltaId ??
		`catalog-restriction:${input.scope}:${input.effect}:${target}:${input.ruleId ?? "runtime"}`;
	const structural =
		input.toolId || input.integrationId
			? resolveStructuralRequest(catalog, {
					...(input.toolId ? { toolId: input.toolId } : { toolId: "" }),
					...(input.integrationId ? { integrationId: input.integrationId } : {}),
					...(input.capabilityId ? { capabilityId: input.capabilityId } : {}),
				})
			: null;
	const deltaInput: ContextDeltaInput = {
		kind: "catalog-restriction",
		deltaId,
		payload: {
			effect: input.effect,
			state: input.effect === "deny" ? "temporary-deny" : "temporary-grant",
			scope: input.scope,
			...(input.toolId ? { toolId: input.toolId } : {}),
			...(input.integrationId ? { integrationId: input.integrationId } : {}),
			...(input.capabilityId ? { capabilityId: input.capabilityId } : {}),
			...(input.ruleId ? { ruleId: input.ruleId } : {}),
			structureVersion: input.structureVersion ?? catalog.structureVersion,
		},
	};
	const published = emit?.(deltaInput) ?? null;
	return {
		catalog,
		catalogUnchanged: true,
		delta: deltaInput,
		published: published !== null,
		visible: structural ? structural.visible : true,
		structural,
	};
}

export function recordStructuralCatalogRebuild(
	runtime: Pick<ContextDeltaRuntime, "getState" | "rebuild"> | null | undefined,
	refresh: StructuralCatalogRefresh,
	detail?: string,
): ContextRebuildRecord | null {
	if (!runtime || !refresh.changed || refresh.rebuildReason === undefined) return null;
	const state = runtime.getState();
	if (state.structureVersion >= refresh.structureVersion) return null;
	return runtime.rebuild({
		reason: STRUCTURAL_CATALOG_REBUILD_REASON,
		prefix: state.prefix,
		structureVersion: refresh.structureVersion,
		...(detail ? { detail } : {}),
	});
}

/** Filtered snapshot for worker briefs/authorization at the structural version. */
export function structuralCatalogSnapshot(catalog: StructuralCatalog): CapabilityCatalogSnapshot {
	const visibleTools = new Set(catalog.entries.map((entry) => entry.toolId));
	const hiddenIntegrations = new Set(
		catalog.hidden.filter((entry) => entry.kind === "integration").map((entry) => entry.id),
	);
	return {
		catalogVersion: catalog.structureVersion,
		capabilities: catalog.catalog.capabilities.map((item) => structuredClone(item)),
		tools: catalog.catalog.tools
			.filter((tool) => visibleTools.has(tool.id))
			.map((item) => structuredClone(item)),
		integrations: catalog.catalog.integrations
			.filter((integration) => !hiddenIntegrations.has(integration.id))
			.map((item) => structuredClone(item)),
		repos: catalog.catalog.repos.map((item) => structuredClone(item)),
		classifications: catalog.catalog.classifications.map((item) => structuredClone(item)),
	};
}

export interface StructuralPermissionsFormatOptions {
	target?: { toolId?: ExactId; integrationId?: ExactId };
	maxListedToolsPerIntegration?: number;
}

export function formatStructuralCatalogPermissions(
	catalog: StructuralCatalog,
	options: StructuralPermissionsFormatOptions = {},
): string[] {
	const maxListed = options.maxListedToolsPerIntegration ?? 8;
	const formatHidden = (entry: StructuralCatalogHiddenEntry): string =>
		`Hidden ${entry.kind} ${entry.id}${entry.integrationId ? ` (integration ${entry.integrationId})` : ""}: ${entry.reasonCode} — ${entry.reason} Activation: ${entry.activation} Remedy: ${entry.remedy}`;
	if (options.target) {
		const target = options.target;
		const matches = catalog.hidden.filter((entry) => {
			if (target.toolId && entry.kind === "tool" && entry.id === target.toolId) return true;
			if (target.integrationId && entry.kind === "integration" && entry.id === target.integrationId) return true;
			if (target.integrationId && entry.kind === "tool" && entry.integrationId === target.integrationId) return true;
			return false;
		});
		if (matches.length > 0) return matches.map(formatHidden);
		const visible = catalog.entries.find(
			(entry) =>
				(!target.toolId || entry.toolId === target.toolId) &&
				(!target.integrationId || entry.integrationId === target.integrationId),
		);
		if (visible) {
			return [
				`Structural availability: tool ${visible.toolId} (integration ${visible.integrationId}) is model-visible at structure version ${catalog.structureVersion}.`,
			];
		}
		return [
			`Structural availability: no catalog entry matches${target.toolId ? ` tool ${target.toolId}` : ""}${
				target.integrationId ? ` integration ${target.integrationId}` : ""
			} at structure version ${catalog.structureVersion}; unknown operations still require central classification/approval.`,
		];
	}
	const lines: string[] = [
		`Structural catalog (actor=${catalog.actor} role=${catalog.role} structureVersion=${catalog.structureVersion}): ${catalog.entries.length} model-visible tool(s), ${catalog.hidden.length} structurally hidden entry(ies).`,
	];
	const hiddenIntegrations = catalog.hidden.filter((entry) => entry.kind === "integration");
	const hiddenTools = catalog.hidden.filter((entry) => entry.kind === "tool");
	for (const entry of hiddenIntegrations) {
		const tools = hiddenTools
			.filter((tool) => tool.integrationId === entry.id)
			.map((tool) => tool.id)
			.sort(compareText);
		const toolNote =
			tools.length === 0
				? ""
				: tools.length <= maxListed
					? ` Hidden tools: ${tools.join(", ")}.`
					: ` ${tools.length} hidden tools (${tools.slice(0, maxListed).join(", ")}, …).`;
		lines.push(`${formatHidden(entry)}${toolNote}`);
	}
	for (const entry of hiddenTools) {
		if (entry.reasonCode === "integration-disabled" && hiddenIntegrations.some((integration) => integration.id === entry.integrationId)) {
			continue;
		}
		lines.push(formatHidden(entry));
	}
	return lines;
}
