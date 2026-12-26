import type { ExtensionAPI, Theme, ToolDefinition, ToolExposure, ToolNamespace } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";

import {
	createJiraClient,
	formatAuthCheck,
	formatComments,
	formatIssue,
	formatProject,
	formatProjectList,
	formatSearchResults,
	formatTransitions,
} from "./jira_client.mjs";

export interface JiraClientOptions {
	env?: Record<string, string | undefined>;
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
	baseUrl?: string;
	tokenFile?: string;
}

export interface JiraToolDetails {
	ok?: boolean;
	error?: string;
	baseUrl?: string;
	key?: string;
	id?: string;
	commentId?: string;
	transitionId?: string;
	transitionName?: string;
	updatedFields?: string[];
	total?: number;
	count?: number;
}

const CheckAuthParams = Type.Object({}, { additionalProperties: false });

const GetIssueParams = Type.Object(
	{
		issueKey: Type.String({ description: "Jira issue key (e.g. PROJ-123)." }),
		fields: Type.Optional(Type.Array(Type.String(), { description: "Optional list of field names to retrieve." })),
		expand: Type.Optional(
			Type.String({ description: "Optional Jira expand parameter (e.g. renderedFields,changelog)." }),
		),
		includeComments: Type.Optional(
			Type.Boolean({ description: "Include comments in formatted output (default true)." }),
		),
		maxComments: Type.Optional(
			Type.Integer({ description: "Maximum number of most recent comments to include (default 10)." }),
		),
	},
	{ additionalProperties: false },
);

const SearchParams = Type.Object(
	{
		jql: Type.String({ description: "Jira Query Language (JQL) query string." }),
		startAt: Type.Optional(Type.Integer({ description: "Zero-based pagination offset (default 0)." })),
		maxResults: Type.Optional(Type.Integer({ description: "Maximum number of issues to return (1-50, default 20)." })),
		fields: Type.Optional(
			Type.Array(Type.String(), { description: "Optional list of fields to return for each issue." }),
		),
	},
	{ additionalProperties: false },
);

const GetCommentsParams = Type.Object(
	{
		issueKey: Type.String({ description: "Jira issue key (e.g. PROJ-123)." }),
		startAt: Type.Optional(Type.Integer({ description: "Zero-based pagination offset (default 0)." })),
		maxResults: Type.Optional(Type.Integer({ description: "Maximum number of comments to return (1-50, default 20)." })),
	},
	{ additionalProperties: false },
);

const GetTransitionsParams = Type.Object(
	{
		issueKey: Type.String({ description: "Jira issue key (e.g. PROJ-123)." }),
	},
	{ additionalProperties: false },
);

const GetProjectParams = Type.Object(
	{
		projectKey: Type.Optional(
			Type.String({
				description: "Optional Jira project key (e.g. PROJ). Omit to list all accessible projects.",
			}),
		),
	},
	{ additionalProperties: false },
);

const AddCommentParams = Type.Object(
	{
		issueKey: Type.String({ description: "Jira issue key (e.g. PROJ-123)." }),
		body: Type.String({ description: "Comment text." }),
		visibilityType: Type.Optional(
			Type.String({ description: "Optional visibility restriction type (e.g. role or group)." }),
		),
		visibilityValue: Type.Optional(
			Type.String({ description: "Optional visibility restriction value (e.g. Developers)." }),
		),
	},
	{ additionalProperties: false },
);

const TransitionIssueParams = Type.Object(
	{
		issueKey: Type.String({ description: "Jira issue key (e.g. PROJ-123)." }),
		transitionId: Type.Optional(Type.String({ description: "Transition ID (from jira_get_transitions)." })),
		transitionName: Type.Optional(
			Type.String({ description: "Case-insensitive transition name if transitionId is not provided." }),
		),
		comment: Type.Optional(Type.String({ description: "Optional comment to add during the transition." })),
		resolution: Type.Optional(Type.String({ description: "Optional resolution name (e.g. Done, Fixed)." })),
		fields: Type.Optional(
			Type.Record(Type.String(), Type.Unknown(), {
				description: "Optional additional Jira fields required by the transition screen.",
			}),
		),
	},
	{ additionalProperties: false },
);

const CreateIssueParams = Type.Object(
	{
		projectKey: Type.String({ description: "Jira project key (e.g. PROJ)." }),
		issueType: Type.String({ description: "Issue type name (e.g. Bug, Task, Story)." }),
		summary: Type.String({ description: "Issue summary/title." }),
		description: Type.Optional(Type.String({ description: "Optional issue description." })),
		priority: Type.Optional(Type.String({ description: "Optional priority name (e.g. High, Medium)." })),
		assignee: Type.Optional(
			Type.Union([Type.String(), Type.Null()], {
				description: "Optional assignee username, or null/empty string for unassigned.",
			}),
		),
		labels: Type.Optional(Type.Array(Type.String(), { description: "Optional list of labels." })),
		components: Type.Optional(Type.Array(Type.String(), { description: "Optional list of component names." })),
		parentKey: Type.Optional(Type.String({ description: "Optional parent issue key (e.g. PROJ-100) for subtasks." })),
		extraFields: Type.Optional(
			Type.Record(Type.String(), Type.Unknown(), { description: "Optional additional Jira fields object." }),
		),
	},
	{ additionalProperties: false },
);

const UpdateIssueParams = Type.Object(
	{
		issueKey: Type.String({ description: "Jira issue key (e.g. PROJ-123)." }),
		summary: Type.Optional(Type.String({ description: "Updated summary/title." })),
		description: Type.Optional(Type.String({ description: "Updated description." })),
		priority: Type.Optional(Type.String({ description: "Updated priority name." })),
		assignee: Type.Optional(
			Type.Union([Type.String(), Type.Null()], {
				description: "Updated assignee username, or null/empty string to unassign.",
			}),
		),
		labels: Type.Optional(Type.Array(Type.String(), { description: "Updated labels list." })),
		components: Type.Optional(Type.Array(Type.String(), { description: "Updated component names list." })),
		extraFields: Type.Optional(
			Type.Record(Type.String(), Type.Unknown(), { description: "Optional additional Jira fields object." }),
		),
	},
	{ additionalProperties: false },
);

function toToolSuccess(text: string, details: JiraToolDetails = { ok: true }) {
	const truncation = truncateHead(text, {
		maxLines: DEFAULT_MAX_LINES,
		maxBytes: DEFAULT_MAX_BYTES,
	});
	if (!truncation.truncated) {
		return {
			content: [{ type: "text" as const, text: truncation.content }],
			details,
		};
	}
	const notice = truncation.firstLineExceedsLimit
		? `[Output truncated: first line (${formatSize(truncation.totalBytes)}) exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit.]`
		: `[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}; limit: ${DEFAULT_MAX_LINES} lines / ${formatSize(DEFAULT_MAX_BYTES)}).]`;
	const boundedText = truncation.content ? `${truncation.content}\n\n${notice}` : notice;
	return {
		content: [{ type: "text" as const, text: boundedText }],
		details,
	};
}

function toToolError(err: unknown) {
	const message = err instanceof Error ? err.message : String(err);
	return {
		content: [{ type: "text" as const, text: message }],
		details: { error: message } as JiraToolDetails,
		isError: true,
	};
}

function renderJiraCall(toolName: string, args: Record<string, unknown> | undefined, theme: Theme): Text {
	let text = theme.fg("toolTitle", theme.bold(toolName));
	if (args && typeof args === "object") {
		const parts: string[] = [];
		if (typeof args.issueKey === "string" && args.issueKey.trim()) {
			parts.push(theme.fg("accent", args.issueKey.trim().toUpperCase()));
		} else if (typeof args.projectKey === "string" && args.projectKey.trim()) {
			parts.push(theme.fg("accent", args.projectKey.trim().toUpperCase()));
		}
		if (typeof args.issueType === "string" && args.issueType.trim()) {
			parts.push(theme.fg("muted", args.issueType.trim()));
		}
		if (typeof args.summary === "string" && args.summary.trim()) {
			const summary = args.summary.trim();
			parts.push(theme.fg("dim", `"${summary.length > 50 ? `${summary.slice(0, 47)}...` : summary}"`));
		}
		if (typeof args.jql === "string" && args.jql.trim()) {
			const jql = args.jql.trim();
			parts.push(theme.fg("dim", jql.length > 60 ? `${jql.slice(0, 57)}...` : jql));
		}
		if (typeof args.transitionName === "string" && args.transitionName.trim()) {
			parts.push(theme.fg("muted", `-> ${args.transitionName.trim()}`));
		} else if (typeof args.transitionId === "string" && args.transitionId.trim()) {
			parts.push(theme.fg("muted", `-> #${args.transitionId.trim()}`));
		}
		if (parts.length > 0) {
			text += ` ${parts.join(" ")}`;
		}
	}
	return new Text(text, 0, 0);
}

function renderJiraResult(
	result: { content: Array<{ type: string; text?: string }>; details?: JiraToolDetails; isError?: boolean },
	options: { expanded: boolean; isPartial: boolean },
	theme: Theme,
	context?: { isError?: boolean },
): Text {
	if (options.isPartial) {
		return new Text(theme.fg("warning", "Querying Jira..."), 0, 0);
	}
	const firstText = result.content.find((c) => c.type === "text")?.text ?? "";
	const isError = Boolean(context?.isError ?? (result as { isError?: boolean }).isError);
	const errorMessage = result.details?.error ?? (isError ? firstText : undefined);
	if (isError || errorMessage) {
		return new Text(theme.fg("error", `Error: ${errorMessage || "Unknown error"}`), 0, 0);
	}
	if (options.expanded) {
		return new Text(firstText, 0, 0);
	}
	const lines = firstText.split("\n").filter((line) => line.trim().length > 0);
	const summary = lines[0] ?? "OK";
	if (lines.length <= 1) {
		return new Text(theme.fg("success", "✓ ") + theme.fg("text", summary), 0, 0);
	}
	return new Text(
		`${theme.fg("success", "✓ ")}${theme.fg("text", summary)}\n${theme.fg("dim", `(${lines.length - 1} more lines)`)}`,
		0,
		0,
	);
}

export function createJiraToolDefinitions(
	clientOptions: JiraClientOptions = {},
): ToolDefinition<any, JiraToolDetails>[] {
	const client = createJiraClient(clientOptions);

	return [
		{
			name: "jira_check_auth",
			label: "Jira Check Auth",
			description: "Verify Jira Server/Data Center connectivity and Personal Access Token authentication.",
			promptSnippet: "Verify Jira connectivity and PAT authentication",
			parameters: CheckAuthParams,
			async execute() {
				try {
					const result = await client.checkAuth();
					return toToolSuccess(formatAuthCheck(result), {
						ok: true,
						baseUrl: result.baseUrl,
					});
				} catch (err) {
					return toToolError(err);
				}
			},
			renderCall(args, theme) {
				return renderJiraCall("jira_check_auth", args, theme);
			},
			renderResult(result, options, theme, context) {
				return renderJiraResult(result, options, theme, context);
			},
		},
		{
			name: "jira_get_issue",
			label: "Jira Get Issue",
			description: "Fetch full details of a Jira issue by key (e.g. PROJ-123).",
			promptSnippet: "Fetch full details of a Jira issue by key",
			parameters: GetIssueParams,
			async execute(_toolCallId, params: Static<typeof GetIssueParams>) {
				try {
					const { issueKey, fields, expand, includeComments = true, maxComments = 10 } = params ?? {};
					const issue = await client.getIssue(issueKey, { fields, expand });
					const text = formatIssue(issue, client.getBaseUrl(), { includeComments, maxComments });
					return toToolSuccess(text, {
						ok: true,
						key: issue?.key ?? issueKey.trim().toUpperCase(),
					});
				} catch (err) {
					return toToolError(err);
				}
			},
			renderCall(args, theme) {
				return renderJiraCall("jira_get_issue", args, theme);
			},
			renderResult(result, options, theme, context) {
				return renderJiraResult(result, options, theme, context);
			},
		},
		{
			name: "jira_search",
			label: "Jira Search",
			description: "Search Jira issues using a JQL query.",
			promptSnippet: "Search Jira issues with a JQL query",
			parameters: SearchParams,
			async execute(_toolCallId, params: Static<typeof SearchParams>) {
				try {
					const { jql, startAt = 0, maxResults = 20, fields } = params ?? {};
					const data = await client.searchIssues(jql, { startAt, maxResults, fields });
					const text = formatSearchResults(data, client.getBaseUrl());
					return toToolSuccess(text, {
						ok: true,
						total: data?.total ?? 0,
						count: Array.isArray(data?.issues) ? data.issues.length : 0,
					});
				} catch (err) {
					return toToolError(err);
				}
			},
			renderCall(args, theme) {
				return renderJiraCall("jira_search", args, theme);
			},
			renderResult(result, options, theme, context) {
				return renderJiraResult(result, options, theme, context);
			},
		},
		{
			name: "jira_get_comments",
			label: "Jira Get Comments",
			description: "List comments on a Jira issue with pagination.",
			promptSnippet: "List comments on a Jira issue",
			parameters: GetCommentsParams,
			async execute(_toolCallId, params: Static<typeof GetCommentsParams>) {
				try {
					const { issueKey, startAt = 0, maxResults = 20 } = params ?? {};
					const data = await client.getComments(issueKey, { startAt, maxResults });
					const key = issueKey.trim().toUpperCase();
					const text = formatComments(key, data, client.getBaseUrl());
					return toToolSuccess(text, {
						ok: true,
						key,
						total: data?.total ?? 0,
					});
				} catch (err) {
					return toToolError(err);
				}
			},
			renderCall(args, theme) {
				return renderJiraCall("jira_get_comments", args, theme);
			},
			renderResult(result, options, theme, context) {
				return renderJiraResult(result, options, theme, context);
			},
		},
		{
			name: "jira_get_transitions",
			label: "Jira Get Transitions",
			description: "List available workflow transitions for a Jira issue.",
			promptSnippet: "List available workflow transitions for a Jira issue",
			parameters: GetTransitionsParams,
			async execute(_toolCallId, params: Static<typeof GetTransitionsParams>) {
				try {
					const { issueKey } = params ?? {};
					const data = await client.getTransitions(issueKey);
					const key = issueKey.trim().toUpperCase();
					const text = formatTransitions(key, data);
					return toToolSuccess(text, {
						ok: true,
						key,
						count: Array.isArray(data?.transitions) ? data.transitions.length : 0,
					});
				} catch (err) {
					return toToolError(err);
				}
			},
			renderCall(args, theme) {
				return renderJiraCall("jira_get_transitions", args, theme);
			},
			renderResult(result, options, theme, context) {
				return renderJiraResult(result, options, theme, context);
			},
		},
		{
			name: "jira_get_project",
			label: "Jira Get Project",
			description: "Get metadata for a Jira project by key, or list all accessible projects when omitted.",
			promptSnippet: "Get Jira project metadata or list accessible projects",
			parameters: GetProjectParams,
			async execute(_toolCallId, params: Static<typeof GetProjectParams>) {
				try {
					const { projectKey } = params ?? {};
					const data = await client.getProject(projectKey);
					if (projectKey && String(projectKey).trim() !== "") {
						return toToolSuccess(formatProject(data, client.getBaseUrl()), {
							ok: true,
							key: data?.key ?? String(projectKey).trim().toUpperCase(),
						});
					}
					return toToolSuccess(formatProjectList(data, client.getBaseUrl()), {
						ok: true,
						count: Array.isArray(data) ? data.length : 0,
					});
				} catch (err) {
					return toToolError(err);
				}
			},
			renderCall(args, theme) {
				return renderJiraCall("jira_get_project", args, theme);
			},
			renderResult(result, options, theme, context) {
				return renderJiraResult(result, options, theme, context);
			},
		},
		{
			name: "jira_add_comment",
			label: "Jira Add Comment",
			description: "Add a comment to a Jira issue.",
			promptSnippet: "Add a comment to a Jira issue",
			parameters: AddCommentParams,
			async execute(_toolCallId, params: Static<typeof AddCommentParams>) {
				try {
					const { issueKey, body, visibilityType, visibilityValue } = params ?? {};
					const created = await client.addComment(issueKey, body, { visibilityType, visibilityValue });
					const normalizedKey = issueKey.trim().toUpperCase();
					const browseUrl = `${client.getBaseUrl()}/browse/${normalizedKey}`;
					const author = created?.author?.displayName || created?.author?.name || "current user";
					const text = `Added comment #${created?.id ?? "?"} to [${normalizedKey}](${browseUrl}) by ${author}.`;
					return toToolSuccess(text, {
						ok: true,
						key: normalizedKey,
						commentId: created?.id != null ? String(created.id) : undefined,
					});
				} catch (err) {
					return toToolError(err);
				}
			},
			renderCall(args, theme) {
				return renderJiraCall("jira_add_comment", args, theme);
			},
			renderResult(result, options, theme, context) {
				return renderJiraResult(result, options, theme, context);
			},
		},
		{
			name: "jira_transition_issue",
			label: "Jira Transition Issue",
			description: "Transition a Jira issue to another workflow status by transition ID or name.",
			promptSnippet: "Transition a Jira issue workflow status",
			parameters: TransitionIssueParams,
			async execute(_toolCallId, params: Static<typeof TransitionIssueParams>) {
				try {
					const { issueKey, transitionId, transitionName, comment, resolution, fields } = params ?? {};
					const res = await client.transitionIssue(issueKey, {
						transitionId,
						transitionName,
						comment,
						resolution,
						fields,
					});
					const browseUrl = `${client.getBaseUrl()}/browse/${res.key}`;
					const label = res.transitionName ? `${res.transitionName} (id: ${res.transitionId})` : `id: ${res.transitionId}`;
					const text = `Transitioned [${res.key}](${browseUrl}) using transition ${label}.`;
					return toToolSuccess(text, {
						ok: true,
						key: res.key,
						transitionId: res.transitionId,
						transitionName: res.transitionName,
					});
				} catch (err) {
					return toToolError(err);
				}
			},
			renderCall(args, theme) {
				return renderJiraCall("jira_transition_issue", args, theme);
			},
			renderResult(result, options, theme, context) {
				return renderJiraResult(result, options, theme, context);
			},
		},
		{
			name: "jira_create_issue",
			label: "Jira Create Issue",
			description: "Create a new Jira issue in a project.",
			promptSnippet: "Create a new Jira issue",
			parameters: CreateIssueParams,
			async execute(_toolCallId, params: Static<typeof CreateIssueParams>) {
				try {
					const created = await client.createIssue(params ?? {});
					const browseUrl = `${client.getBaseUrl()}/browse/${created.key}`;
					const text = `Created Jira issue [${created.key}](${browseUrl}) (id: ${created.id}).`;
					return toToolSuccess(text, {
						ok: true,
						key: created.key,
						id: created.id != null ? String(created.id) : undefined,
					});
				} catch (err) {
					return toToolError(err);
				}
			},
			renderCall(args, theme) {
				return renderJiraCall("jira_create_issue", args, theme);
			},
			renderResult(result, options, theme, context) {
				return renderJiraResult(result, options, theme, context);
			},
		},
		{
			name: "jira_update_issue",
			label: "Jira Update Issue",
			description: "Update fields on an existing Jira issue.",
			promptSnippet: "Update fields on an existing Jira issue",
			parameters: UpdateIssueParams,
			async execute(_toolCallId, params: Static<typeof UpdateIssueParams>) {
				try {
					const { issueKey, summary, description, priority, assignee, labels, components, extraFields } = params ?? {};
					const res = await client.updateIssue(issueKey, {
						summary,
						description,
						priority,
						assignee,
						labels,
						components,
						extraFields,
					});
					const browseUrl = `${client.getBaseUrl()}/browse/${res.key}`;
					const text = `Updated Jira issue [${res.key}](${browseUrl}) (fields: ${res.updatedFields.join(", ")}).`;
					return toToolSuccess(text, {
						ok: true,
						key: res.key,
						updatedFields: res.updatedFields,
					});
				} catch (err) {
					return toToolError(err);
				}
			},
			renderCall(args, theme) {
				return renderJiraCall("jira_update_issue", args, theme);
			},
			renderResult(result, options, theme, context) {
				return renderJiraResult(result, options, theme, context);
			},
		},
	];
}

export const JIRA_NAMESPACE: ToolNamespace = {
	name: "jira",
	description: "Jira Server/Data Center tools (PAT auth)",
};

export function resolveJiraToolExposure(activeTools: readonly string[]): ToolExposure {
	return activeTools.some((name) => name === "codemode" || name === "tool_search")
		? "deferred"
		: "direct";
}

export default function jiraExtension(pi: ExtensionAPI, clientOptions: JiraClientOptions = {}): void {
	const tools = createJiraToolDefinitions(clientOptions);
	let appliedExposure: ToolExposure | undefined;
	let toolsRegistered = false;

	const registerJiraTools = (): void => {
		let exposure: ToolExposure = "direct";
		try {
			if (typeof pi.getActiveTools === "function") {
				exposure = resolveJiraToolExposure(pi.getActiveTools());
			}
		} catch (error) {
			console.error(
				`[jira] could not resolve tool exposure: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (toolsRegistered && appliedExposure === exposure) return;
		const wasDirect = toolsRegistered && appliedExposure === "direct";
		toolsRegistered = true;
		appliedExposure = exposure;
		for (const tool of tools) {
			pi.registerTool(
				exposure === "deferred"
					? { ...tool, exposure, namespace: JIRA_NAMESPACE }
					: { ...tool, exposure },
			);
		}
		if (
			wasDirect &&
			exposure === "deferred" &&
			typeof pi.getActiveTools === "function" &&
			typeof pi.setActiveTools === "function"
		) {
			const deferredNames = new Set(tools.map((tool) => tool.name));
			pi.setActiveTools(pi.getActiveTools().filter((name) => !deferredNames.has(name)));
		}
	};

	if (typeof pi.getActiveTools !== "function") {
		registerJiraTools();
	} else {
		try {
			pi.getActiveTools();
			registerJiraTools();
		} catch {
			// pi throws during extension load before the runtime binds; defer to
			// `session_start` so `exposure: "deferred"` tools are not pre-activated as direct.
		}
	}

	pi.on("session_start", async () => {
		registerJiraTools();
	});

	pi.on("before_agent_start", async () => {
		registerJiraTools();
	});
}
