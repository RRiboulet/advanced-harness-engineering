/**
 * Typed capability/catalog registry for UCE-01.
 *
 * This module is deliberately side-effect free. Distributed extensions register
 * exact descriptors and classifiers; they do not make allow decisions here.
 * Credential values and invocation inputs are intentionally not registry data.
 */

export type ExactId = string;
export type OperationClass = "ordinary" | "sensitive" | "unknown" | "hard-denied";

export interface CapabilityDescriptor {
	id: ExactId;
	defaultClass: OperationClass;
	tools: readonly ExactId[];
	integrations: readonly ExactId[];
	activation: string;
}

export interface ToolDescriptor {
	id: ExactId;
	integrationId: ExactId;
	defaultClass: OperationClass;
	activation: string;
}

export interface IntegrationDescriptor {
	id: ExactId;
	defaultClass: OperationClass;
	tools: readonly ExactId[];
	activation: string;
}

export interface RepoDescriptor {
	id: ExactId;
	activation: string;
}

export interface OperationClassification {
	operation: ExactId;
	class: OperationClass;
	capabilities: readonly ExactId[];
	source: ExactId;
	readOnlyDeclarationTrusted: boolean;
	/** Stable, secret-free operation identity; never a call/run ID or input body. */
	equivalenceKey: ExactId;
}

export interface CapabilityCatalogSnapshot {
	catalogVersion: number;
	capabilities: readonly CapabilityDescriptor[];
	tools: readonly ToolDescriptor[];
	integrations: readonly IntegrationDescriptor[];
	repos: readonly RepoDescriptor[];
	classifications: readonly OperationClassification[];
}

const OPERATION_CLASSES: ReadonlySet<string> = new Set(["ordinary", "sensitive", "unknown", "hard-denied"]);

function requiredText(value: string, label: string): string {
	if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a non-empty exact ID`);
	if (value.length > 512 || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error(`${label} is not a canonical exact ID`);
	return value;
}

function exactIds(values: readonly ExactId[], label: string): ExactId[] {
	if (!Array.isArray(values)) throw new Error(`${label} must be an array of exact IDs`);
	return [...new Set(values.map((value) => requiredText(value, label)))].sort();
}

function operationClass(value: OperationClass, label: string): OperationClass {
	if (!OPERATION_CLASSES.has(value)) throw new Error(`${label} has an invalid operation class`);
	return value;
}

function activation(value: string): string {
	if (typeof value !== "string" || !value.trim()) throw new Error("activation remedy must be non-empty");
	return value.trim();
}

function clone<T>(value: T): T {
	return structuredClone(value);
}

function byId<T extends { id: string }>(left: T, right: T): number {
	return left.id.localeCompare(right.id);
}

/** One catalog owner. Exact duplicate registrations are idempotent; conflicts fail closed. */
export class CapabilityRegistry {
	private readonly capabilities = new Map<ExactId, CapabilityDescriptor>();
	private readonly tools = new Map<ExactId, ToolDescriptor>();
	private readonly integrations = new Map<ExactId, IntegrationDescriptor>();
	private readonly repos = new Map<ExactId, RepoDescriptor>();
	private readonly classifications = new Map<ExactId, Map<ExactId, OperationClassification>>();
	private version = 0;

	constructor(includeBuiltIns = true) {
		if (includeBuiltIns) this.registerBuiltIns();
	}

	get catalogVersion(): number {
		return this.version;
	}

	private register<T extends { id: string }>(
		map: Map<string, T>,
		descriptor: T,
		kind: string,
	): void {
		const existing = map.get(descriptor.id);
		if (existing) {
			if (JSON.stringify(existing) === JSON.stringify(descriptor)) return;
			throw new Error(`Conflicting ${kind} descriptor for ${descriptor.id}`);
		}
		map.set(descriptor.id, clone(descriptor));
		this.version += 1;
	}

	registerCapability(descriptor: CapabilityDescriptor): void {
		this.register(
			this.capabilities,
			{
				id: requiredText(descriptor.id, "capability ID"),
				defaultClass: operationClass(descriptor.defaultClass, "capability"),
				tools: exactIds(descriptor.tools, "capability tools"),
				integrations: exactIds(descriptor.integrations, "capability integrations"),
				activation: activation(descriptor.activation),
			},
			"capability",
		);
	}

	registerTool(descriptor: ToolDescriptor): void {
		const normalized: ToolDescriptor = {
			id: requiredText(descriptor.id, "tool ID"),
			integrationId: requiredText(descriptor.integrationId, "tool integration ID"),
			defaultClass: operationClass(descriptor.defaultClass, "tool"),
			activation: activation(descriptor.activation),
		};
		if (!this.integrations.has(normalized.integrationId)) {
			throw new Error(`Unknown integration ${normalized.integrationId} for tool ${normalized.id}`);
		}
		this.register(this.tools, normalized, "tool");
	}

	registerIntegration(descriptor: IntegrationDescriptor): void {
		this.register(
			this.integrations,
			{
				id: requiredText(descriptor.id, "integration ID"),
				defaultClass: operationClass(descriptor.defaultClass, "integration"),
				tools: exactIds(descriptor.tools, "integration tools"),
				activation: activation(descriptor.activation),
			},
			"integration",
		);
	}

	registerRepo(descriptor: RepoDescriptor): void {
		this.register(
			this.repos,
			{ id: requiredText(descriptor.id, "repo ID"), activation: activation(descriptor.activation) },
			"repo",
		);
	}

	registerClassification(classification: OperationClassification): void {
		const normalized: OperationClassification = {
			operation: requiredText(classification.operation, "operation ID"),
			class: operationClass(classification.class, "classification"),
			capabilities: exactIds(classification.capabilities, "classification capabilities"),
			source: requiredText(classification.source, "classifier source"),
			readOnlyDeclarationTrusted: classification.readOnlyDeclarationTrusted === true,
			equivalenceKey: requiredText(classification.equivalenceKey, "classification equivalence key"),
		};
		for (const capability of normalized.capabilities) {
			if (!this.capabilities.has(capability)) throw new Error(`Unknown capability ${capability} in classifier`);
		}
		let bySource = this.classifications.get(normalized.operation);
		const existing = bySource?.get(normalized.source);
		if (existing) {
			if (JSON.stringify(existing) === JSON.stringify(normalized)) return;
			throw new Error(`Conflicting classifier for ${normalized.operation} from ${normalized.source}`);
		}
		if (!bySource) {
			bySource = new Map();
			this.classifications.set(normalized.operation, bySource);
		}
		bySource.set(normalized.source, clone(normalized));
		this.version += 1;
	}

	getCapability(id: ExactId): CapabilityDescriptor | undefined {
		const value = this.capabilities.get(id);
		return value ? clone(value) : undefined;
	}

	getTool(id: ExactId): ToolDescriptor | undefined {
		const value = this.tools.get(id);
		return value ? clone(value) : undefined;
	}

	getIntegration(id: ExactId): IntegrationDescriptor | undefined {
		const value = this.integrations.get(id);
		return value ? clone(value) : undefined;
	}

	getRepo(id: ExactId): RepoDescriptor | undefined {
		const value = this.repos.get(id);
		return value ? clone(value) : undefined;
	}

	listIntegrations(): readonly IntegrationDescriptor[] {
		return [...this.integrations.values()].sort(byId).map(clone);
	}

	classificationsFor(operation: ExactId): readonly OperationClassification[] {
		return [...(this.classifications.get(operation)?.values() ?? [])]
			.sort((left, right) => left.source.localeCompare(right.source) || left.equivalenceKey.localeCompare(right.equivalenceKey))
			.map(clone);
	}

	snapshot(): CapabilityCatalogSnapshot {
		return {
			catalogVersion: this.version,
			capabilities: [...this.capabilities.values()].sort(byId).map(clone),
			tools: [...this.tools.values()].sort(byId).map(clone),
			integrations: [...this.integrations.values()].sort(byId).map(clone),
			repos: [...this.repos.values()].sort(byId).map(clone),
			classifications: [...this.classifications.values()]
				.flatMap((bySource) => [...bySource.values()])
				.sort(
					(left, right) =>
						left.operation.localeCompare(right.operation) ||
						left.source.localeCompare(right.source) ||
						left.equivalenceKey.localeCompare(right.equivalenceKey),
				)
				.map(clone),
		};
	}

	private registerBuiltIns(): void {
		const jiraTools = [
			"jira_check_auth",
			"jira_get_issue",
			"jira_search",
			"jira_get_comments",
			"jira_get_transitions",
			"jira_get_project",
			"jira_add_comment",
			"jira_transition_issue",
			"jira_create_issue",
			"jira_update_issue",
		];
		const localTools = [
			"bash",
			"powershell",
			"read",
			"write",
			"edit",
			"grep",
			"find",
			"glob",
			"ls",
			"todo",
			"subagent",
			"subagent_wait",
			"subagent_status",
			"subagent_cancel",
			"subagent_interrupt",
			"subagent_resume",
			"subagent_clean",
			"worklog",
			"orchestrator_record_review",
		];
		const integrations: IntegrationDescriptor[] = [
			{ id: "local", defaultClass: "ordinary", tools: localTools, activation: "Use the local built-in tool catalog." },
			{ id: "git", defaultClass: "unknown", tools: [], activation: "Review the exact git operation and repository." },
			{ id: "gh", defaultClass: "unknown", tools: [], activation: "Review the exact GitHub operation and repository." },
			{ id: "jira", defaultClass: "unknown", tools: jiraTools, activation: "Enable Jira and approve the exact issue operation." },
			{
				id: "credential-store:pi-auth",
				defaultClass: "unknown",
				tools: [],
				activation: "Approve the exact pi auth credential-store read; never display its contents.",
			},
			{
				id: "credential-store:environment",
				defaultClass: "unknown",
				tools: [],
				activation: "Approve the exact environment credential read; never display its contents.",
			},
			{ id: "web", defaultClass: "unknown", tools: ["web_search", "web_fetch"], activation: "Approve the exact web operation." },
			...["playwright", "chrome-devtools", "openapi", "docker"].map((name) => ({
				id: `mcp:${name}`,
				defaultClass: "unknown" as const,
				tools: [],
				activation: `Enable and approve the exact ${name} MCP operation.`,
			})),
		];
		for (const descriptor of integrations) this.registerIntegration(descriptor);

		for (const id of localTools) {
			const ordinary = !["bash", "powershell", "subagent", "subagent_resume"].includes(id);
			this.registerTool({
				id,
				integrationId: "local",
				defaultClass: ordinary ? "ordinary" : "unknown",
				activation: `Approve the exact ${id} operation and scope.`,
			});
		}
		for (const id of jiraTools) {
			this.registerTool({
				id,
				integrationId: "jira",
				defaultClass: "unknown",
				activation: `Approve the exact ${id} Jira operation and issue scope.`,
			});
		}
		for (const id of ["web_search", "web_fetch"]) {
			this.registerTool({ id, integrationId: "web", defaultClass: "unknown", activation: `Approve ${id}.` });
		}

		for (const [id, integrationsForCapability] of [
			["git:push", ["git"]],
			["gh:write", ["gh"]],
			["env:deploy", ["local"]],
			["system:sudo", ["local"]],
		] as const) {
			this.registerCapability({
				id,
				defaultClass: "sensitive",
				tools: ["bash", "powershell"],
				integrations: integrationsForCapability,
				activation: `Approve the exact ${id} operation for the displayed repository and scope.`,
			});
		}
	}
}

export function createCapabilityRegistry(): CapabilityRegistry {
	return new CapabilityRegistry();
}
