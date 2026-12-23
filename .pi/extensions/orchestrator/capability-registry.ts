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
	/** Binding is optional for catalog import compatibility, but the engine ignores unbound classifiers. */
	toolId?: ExactId;
	integrationId?: ExactId;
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
const EXACT_ID_PATTERN = /^[A-Za-z0-9/][A-Za-z0-9._:/-]{0,511}$/u;
const SECRET_ASSIGNMENT_PATTERN =
	/["']?(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|access[_-]?token|refresh[_-]?token|authorization|cookie|access|refresh)["']?\s*[:=]/iu;

export function isCanonicalExactId(value: unknown): value is ExactId {
	return (
		typeof value === "string" &&
		EXACT_ID_PATTERN.test(value) &&
		!SECRET_ASSIGNMENT_PATTERN.test(value) &&
		!value.includes("*") &&
		(!value.startsWith("/") ||
			(!value.includes("//") &&
				!(value.length > 1 && value.endsWith("/")) &&
				!value.split("/").some((segment) => segment === "." || segment === "..")))
	);
}

function requiredText(value: string, label: string): string {
	if (!isCanonicalExactId(value)) throw new Error(`${label} must be a non-empty canonical exact ID`);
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

/** Pinned MCP manifests use Pi's canonical `mcp__<server>__<tool>` IDs. */
const MCP_TOOL_NAMES: Readonly<Record<string, readonly string[]>> = {
	playwright: [
		"browser_annotate", "browser_click", "browser_close", "browser_console_messages", "browser_cookie_clear",
		"browser_cookie_delete", "browser_cookie_get", "browser_cookie_list", "browser_cookie_set", "browser_drag",
		"browser_drop", "browser_emulate_media", "browser_evaluate", "browser_file_upload", "browser_fill_form",
		"browser_find", "browser_get_config", "browser_handle_dialog", "browser_hide_highlight", "browser_highlight",
		"browser_hover", "browser_localstorage_clear", "browser_localstorage_delete", "browser_localstorage_get",
		"browser_localstorage_list", "browser_localstorage_set", "browser_navigate", "browser_navigate_back",
		"browser_network_request", "browser_network_requests", "browser_network_state_set", "browser_press_key",
		"browser_resize", "browser_resume", "browser_route", "browser_route_list", "browser_run_code_unsafe",
		"browser_select_option", "browser_sessionstorage_clear", "browser_sessionstorage_delete",
		"browser_sessionstorage_get", "browser_sessionstorage_list", "browser_sessionstorage_set",
		"browser_set_storage_state", "browser_snapshot", "browser_start_recording", "browser_storage_state",
		"browser_tabs", "browser_take_screenshot", "browser_type", "browser_unroute", "browser_wait_for",
	],
	"chrome-devtools": [
		"analyze_heapsnapshot_contexts", "click", "click_at", "close_heapsnapshot", "close_page",
		"compare_heapsnapshots", "configure_webauthn", "drag", "emulate", "evaluate", "evaluate_script",
		"execute_3p_developer_tool", "execute_webmcp_tool", "fill", "fill_form", "get_css_styles",
		"get_devtools_comments", "get_heapsnapshot_class_nodes", "get_heapsnapshot_details",
		"get_heapsnapshot_dominators", "get_heapsnapshot_duplicate_strings", "get_heapsnapshot_edges",
		"get_heapsnapshot_object_details", "get_heapsnapshot_retainers", "get_heapsnapshot_retaining_paths",
		"get_heapsnapshot_summary", "get_network_request", "get_os_app_state", "get_tab_id", "handle_dialog",
		"hover", "install_extension", "install_pwa", "launch_pwa", "lighthouse_audit", "list_3p_developer_tools",
		"list_console_messages", "get_console_message", "list_extensions", "list_network_requests", "list_pages",
		"list_webmcp_tools", "mock_network", "navigate", "navigate_page", "new_page", "open_devtools",
		"performance_analyze_insight", "performance_start_trace", "performance_stop_trace", "press_key",
		"query_heapsnapshot_objects", "reload_extension", "remove_network_mock", "resize_page",
		"resolve_devtools_comment", "reveal_in_devtools", "screencast_start", "screencast_stop", "screenshot",
		"select_page", "set_logpoints", "take_heapsnapshot", "take_screenshot", "take_snapshot",
		"trigger_extension_action", "type_text", "uninstall_extension", "uninstall_pwa", "upload_file", "wait_for",
	],
	openapi: ["fetch_swagger_info", "list_endpoints", "get_endpoint_details", "execute_api_request", "validate_api_response"],
	docker: [
		"docker_compose", "docker_compose_control", "docker_container", "docker_container_control", "docker_db",
		"docker_db_admin", "docker_exec", "docker_health", "docker_logs", "docker_resource",
	],
};

function mcpToolId(server: string, tool: string): string {
	return `mcp__${server.replace(/[^A-Za-z0-9_]/gu, "_")}__${tool}`;
}

const MCP_RESOURCE_TOOL_NAMES = [
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"read_mcp_resource",
] as const;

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
			...(classification.toolId !== undefined
				? { toolId: requiredText(classification.toolId, "classifier tool ID") }
				: {}),
			...(classification.integrationId !== undefined
				? { integrationId: requiredText(classification.integrationId, "classifier integration ID") }
				: {}),
			readOnlyDeclarationTrusted: classification.readOnlyDeclarationTrusted === true,
			equivalenceKey: requiredText(classification.equivalenceKey, "classification equivalence key"),
		};
		if (normalized.toolId && !this.tools.has(normalized.toolId)) {
			throw new Error(`Unknown tool ${normalized.toolId} in classifier`);
		}
		if (normalized.integrationId && !this.integrations.has(normalized.integrationId)) {
			throw new Error(`Unknown integration ${normalized.integrationId} in classifier`);
		}
		for (const capability of normalized.capabilities) {
			const descriptor = this.capabilities.get(capability);
			if (!descriptor) throw new Error(`Unknown capability ${capability} in classifier`);
			if (normalized.toolId && !descriptor.tools.includes(normalized.toolId)) {
				throw new Error(`Classifier tool ${normalized.toolId} is not bound to capability ${capability}`);
			}
			if (
				normalized.integrationId &&
				!descriptor.integrations.includes(normalized.integrationId)
			) {
				throw new Error(`Classifier integration ${normalized.integrationId} is not bound to capability ${capability}`);
			}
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

	classificationsFor(
		operation: ExactId,
		binding?: { toolId: ExactId; integrationId: ExactId },
	): readonly OperationClassification[] {
		return [...(this.classifications.get(operation)?.values() ?? [])]
			.filter(
				(classification) =>
					!binding ||
					(classification.toolId === binding.toolId && classification.integrationId === binding.integrationId),
			)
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
		const jiraReadTools = [
			"jira_get_issue",
			"jira_search",
			"jira_get_comments",
			"jira_get_transitions",
			"jira_get_project",
		];
		const jiraWriteTools = [
			"jira_add_comment",
			"jira_transition_issue",
			"jira_create_issue",
			"jira_update_issue",
		];
		const jiraTools = ["jira_check_auth", ...jiraReadTools, ...jiraWriteTools];
		const credentialTools = [
			"bash",
			"powershell",
			"read",
			"write",
			"edit",
			"grep",
			"find",
			"glob",
			"ls",
		];
		const credentialIntegrations = [
			"credential-store:pi-auth",
			"credential-store:environment",
			"credential-store:file",
		] as const;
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
			"codemode",
			"tool_search",
			"todo",
			"subagent",
			"subagent_wait",
			"subagent_status",
			"subagent_cancel",
			"subagent_interrupt",
			"subagent_resume",
			"subagent_clean",
			"orchestrator_worklog",
			"orchestrator_workspace",
			"orchestrator_reserve",
			"orchestrator_message",
			"orchestrator_record_review",
			"orchestrator_override",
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
			{
				id: "credential-store:file",
				defaultClass: "unknown",
				tools: [],
				activation: "Approve the exact credential-file read; never display its contents.",
			},
			{ id: "web", defaultClass: "unknown", tools: ["web_search", "web_fetch"], activation: "Approve the exact web operation." },
			{
				id: "mcp:resources",
				defaultClass: "unknown",
				tools: [...MCP_RESOURCE_TOOL_NAMES],
				activation: "Enable MCP resources and approve the exact resource operation and server scope.",
			},
			...Object.entries(MCP_TOOL_NAMES).map(([name, tools]) => ({
				id: `mcp:${name}`,
				defaultClass: "unknown" as const,
				tools: tools.map((tool) => mcpToolId(name, tool)),
				activation: `Enable and approve the exact ${name} MCP operation.`,
			})),
		];
		for (const descriptor of integrations) this.registerIntegration(descriptor);

		for (const id of localTools) {
			// Known local workflow tools are ordinary; sensitive work inside shell,
			// codemode, and workers is classified at the actual operation seam.
			this.registerTool({
				id,
				integrationId: "local",
				defaultClass: "ordinary",
				activation: `Use the exact ${id} operation within its workflow and role ceilings.`,
			});
		}
		for (const id of jiraTools) {
			this.registerTool({
				id,
				integrationId: "jira",
				defaultClass: jiraReadTools.includes(id) ? "ordinary" : "sensitive",
				activation: `Approve the exact ${id} Jira operation and issue scope.`,
			});
		}
		for (const id of ["web_search", "web_fetch"]) {
			this.registerTool({ id, integrationId: "web", defaultClass: "unknown", activation: `Approve ${id}.` });
		}
		for (const id of MCP_RESOURCE_TOOL_NAMES) {
			this.registerTool({
				id,
				integrationId: "mcp:resources",
				defaultClass: "unknown",
				activation: `Enable MCP resources and approve the exact ${id} operation and server scope.`,
			});
		}
		for (const [server, tools] of Object.entries(MCP_TOOL_NAMES)) {
			for (const tool of tools) {
				const id = mcpToolId(server, tool);
				this.registerTool({
					id,
					integrationId: `mcp:${server}`,
					defaultClass: "unknown",
					activation: `Enable and approve the exact ${server} MCP operation ${tool}.`,
				});
			}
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
		this.registerCapability({
			id: "credential-store:read",
			defaultClass: "sensitive",
			tools: [...credentialTools, "jira_check_auth"],
			integrations: [...credentialIntegrations, "jira"],
			activation: "Approve the exact credential-store read; never display credential contents.",
		});
		this.registerCapability({
			id: "external:mutate",
			defaultClass: "sensitive",
			tools: jiraWriteTools,
			integrations: ["jira"],
			activation: "Approve the exact external mutation and integration scope.",
		});

		for (const id of jiraReadTools) {
			this.registerClassification({
				operation: `tool:${id}`,
				class: "ordinary",
				capabilities: [],
				source: "builtin-jira",
				toolId: id,
				integrationId: "jira",
				readOnlyDeclarationTrusted: true,
				equivalenceKey: `tool:${id}:jira:v1`,
			});
		}
		this.registerClassification({
			operation: "tool:jira_check_auth",
			class: "sensitive",
			capabilities: ["credential-store:read"],
			source: "builtin-jira",
			toolId: "jira_check_auth",
			integrationId: "jira",
			readOnlyDeclarationTrusted: false,
			equivalenceKey: "tool:jira_check_auth:jira:v1",
		});
		for (const id of jiraWriteTools) {
			this.registerClassification({
				operation: `tool:${id}`,
				class: "sensitive",
				capabilities: ["external:mutate"],
				source: "builtin-jira",
				toolId: id,
				integrationId: "jira",
				readOnlyDeclarationTrusted: false,
				equivalenceKey: `tool:${id}:jira:v1`,
			});
		}
		for (const id of MCP_RESOURCE_TOOL_NAMES) {
			this.registerClassification({
				operation: `tool:${id}`,
				class: "unknown",
				capabilities: [],
				source: "builtin-mcp:resources",
				toolId: id,
				integrationId: "mcp:resources",
				readOnlyDeclarationTrusted: false,
				equivalenceKey: `tool:${id}:mcp:resources:v1`,
			});
		}
		for (const [server, tools] of Object.entries(MCP_TOOL_NAMES)) {
			for (const tool of tools) {
				const id = mcpToolId(server, tool);
				this.registerClassification({
					operation: `tool:${id}`,
					class: "unknown",
					capabilities: [],
					source: `builtin-mcp:${server}`,
					toolId: id,
					integrationId: `mcp:${server}`,
					readOnlyDeclarationTrusted: false,
					equivalenceKey: `tool:${id}:mcp:${server}:v1`,
				});
			}
		}
		for (const toolId of credentialTools) {
			for (const integrationId of credentialIntegrations) {
				this.registerClassification({
					operation: "credential-store:read",
					class: "sensitive",
					capabilities: ["credential-store:read"],
					source: `builtin-credential-store:${toolId}:${integrationId}`,
					toolId,
					integrationId,
					readOnlyDeclarationTrusted: false,
					equivalenceKey: `credential-store:read:${toolId}:${integrationId}:v1`,
				});
			}
		}
		for (const toolId of ["bash", "powershell"]) {
			for (const operation of ["host:socket-chmod", "host:destructive-root", "host:policy-file"]) {
				this.registerClassification({
					operation,
					class: "hard-denied",
					capabilities: [],
					source: `builtin-host:${toolId}`,
					toolId,
					integrationId: "local",
					readOnlyDeclarationTrusted: false,
					equivalenceKey: `${operation}:${toolId}:v1`,
				});
			}
		}
		for (const toolId of ["write", "edit"]) {
			this.registerClassification({
				operation: "host:policy-file",
				class: "hard-denied",
				capabilities: [],
				source: `builtin-host:${toolId}`,
				toolId,
				integrationId: "local",
				readOnlyDeclarationTrusted: false,
				equivalenceKey: `host:policy-file:${toolId}:v1`,
			});
		}
	}
}

export function createCapabilityRegistry(): CapabilityRegistry {
	return new CapabilityRegistry();
}
