import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { validateToolArguments } from "@earendil-works/pi-ai";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";

import jiraExtension, {
	createJiraToolDefinitions,
	JIRA_NAMESPACE,
	resolveJiraToolExposure,
} from "../../jira/index.ts";
import { DEFAULT_TOKEN_FILE, createJiraClient, getConfig, jiraRequest } from "../../jira/jira_client.mjs";
import { createFakeHost } from "./fake-pi.ts";

const EXPECTED_TOOLS = [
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
] as const;

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-jira-ext-test-"));
	try {
		return await fn(dir);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

async function writeTokenFile(dir: string, content: string, name = "token"): Promise<string> {
	const filePath = path.join(dir, name);
	await fs.writeFile(filePath, content, "utf8");
	return filePath;
}

async function withCountedReads<T>(filePath: string, fn: () => Promise<T>): Promise<{ result: T; reads: number }> {
	const originalReadFile = fs.readFile;
	let reads = 0;
	fs.readFile = new Proxy(originalReadFile, {
		apply(target, thisArg, args) {
			if (String(args[0]) === filePath) {
				reads += 1;
			}
			return Reflect.apply(target, thisArg, args);
		},
	});
	syncBuiltinESMExports();
	try {
		const result = await fn();
		return { result, reads };
	} finally {
		fs.readFile = originalReadFile;
		syncBuiltinESMExports();
	}
}

function makeResponse({
	status = 200,
	statusText = "OK",
	body = "" as unknown,
	contentType = "application/json;charset=UTF-8",
	redirected = false,
} = {}) {
	const textBody = typeof body === "string" ? body : JSON.stringify(body);
	return {
		status,
		statusText,
		ok: status >= 200 && status < 300,
		redirected,
		headers: {
			get(name: string) {
				if (name.toLowerCase() === "content-type") {
					return contentType;
				}
				return null;
			},
		},
		async text() {
			return textBody;
		},
	} as unknown as Response;
}

describe("pi jira extension: registration and schemas", () => {
	it("loads without a base URL and fails before reading credentials or fetching", async () => {
		const host = createFakeHost();
		let fetchCalled = false;
		const missingTokenFile = path.join(os.tmpdir(), "does-not-exist-pi-jira-test", "missing-token");
		const fetchImpl = (async () => {
			fetchCalled = true;
			throw new Error("should not fetch without a base URL");
		}) as typeof fetch;

		assert.doesNotThrow(() => {
			jiraExtension(host.pi, { env: {}, tokenFile: missingTokenFile, fetchImpl });
		});
		assert.equal(host.tools.size, 10, "missing Jira configuration must not break extension registration");

		const result = (await host.callTool("jira_check_auth", {})) as {
			content: Array<{ type: string; text: string }>;
			isError?: boolean;
		};
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /JIRA_BASE_URL/);
		assert.match(result.content[0].text, /required/i);
		assert.doesNotMatch(result.content[0].text, /token file/i, "configuration must fail before reading the token");
		assert.equal(fetchCalled, false);
	});

	it("loads cleanly without reading any token file at registration time", () => {
		const host = createFakeHost();
		let fetchCalled = false;
		const nonexistentTokenFile = path.join(os.tmpdir(), "does-not-exist-pi-jira-test", "missing-token");

		jiraExtension(host.pi, {
			baseUrl: "https://jira.example.com",
			tokenFile: nonexistentTokenFile,
			fetchImpl: (async () => {
				fetchCalled = true;
				throw new Error("should not fetch at registration time");
			}) as typeof fetch,
		});

		assert.equal(fetchCalled, false);
		assert.deepEqual(host.toolOrder, [...EXPECTED_TOOLS]);
		assert.equal(host.tools.size, 10);
	});

	it("registers all 10 tools with descriptions, promptSnippets, and strict TypeBox schemas", () => {
		const host = createFakeHost();
		jiraExtension(host.pi, {
			baseUrl: "https://jira.example.com",
			tokenFile: "/tmp/unused-jira-token",
		});

		assert.deepEqual(host.toolOrder, [...EXPECTED_TOOLS]);

		for (const name of EXPECTED_TOOLS) {
			const tool = host.tools.get(name);
			assert.ok(tool, `expected tool ${name} to be registered`);
			assert.equal(typeof tool.label, "string");
			assert.ok((tool.label as string).length > 0, `${name} must have a label`);
			assert.equal(typeof tool.description, "string");
			assert.ok((tool.description as string).length > 0, `${name} must have a description`);
			assert.equal(typeof tool.promptSnippet, "string");
			assert.ok((tool.promptSnippet as string).length > 0, `${name} must have a promptSnippet`);
			assert.equal(typeof tool.execute, "function");

			const schema = tool.parameters as Record<string, unknown>;
			assert.equal(schema.type, "object", `${name} parameters must be object schema`);
			assert.equal(typeof schema.properties, "object", `${name} parameters must have properties`);
			assert.equal(schema.additionalProperties, false, `${name} parameters must set additionalProperties: false`);
		}

		// Verify pi-ai schema validation accepts nullable assignee, object extraFields/fields, and rejects unknown props
		const createTool = host.tools.get("jira_create_issue")!;
		const validatedCreate = validateToolArguments(
			{ parameters: createTool.parameters as never },
			{
				name: "jira_create_issue",
				arguments: {
					projectKey: "PROJ",
					issueType: "Task",
					summary: "Test",
					assignee: null,
					extraFields: { customfield_10001: "Team A", nested: { id: 1 } },
				},
			} as never,
		);
		assert.equal(validatedCreate.assignee, null);
		assert.deepEqual(validatedCreate.extraFields, { customfield_10001: "Team A", nested: { id: 1 } });

		const transitionTool = host.tools.get("jira_transition_issue")!;
		const validatedTransition = validateToolArguments(
			{ parameters: transitionTool.parameters as never },
			{
				name: "jira_transition_issue",
				arguments: {
					issueKey: "PROJ-1",
					transitionId: "31",
					fields: { resolution: { name: "Fixed" } },
				},
			} as never,
		);
		assert.deepEqual(validatedTransition.fields, { resolution: { name: "Fixed" } });

		assert.throws(() =>
			validateToolArguments(
				{ parameters: createTool.parameters as never },
				{
					name: "jira_create_issue",
					arguments: {
						projectKey: "PROJ",
						issueType: "Task",
						summary: "Test",
						unexpectedField: true,
					},
				} as never,
			),
		);

		const updateTool = host.tools.get("jira_update_issue")!;
		const validatedUpdate = validateToolArguments(
			{ parameters: updateTool.parameters as never },
			{
				name: "jira_update_issue",
				arguments: {
					issueKey: "PROJ-1",
					assignee: null,
				},
			} as never,
		);
		assert.equal(validatedUpdate.issueKey, "PROJ-1");
		assert.equal(validatedUpdate.assignee, null);

		assert.throws(() =>
			validateToolArguments(
				{ parameters: updateTool.parameters as never },
				{
					name: "jira_update_issue",
					arguments: {
						issueKey: "PROJ-1",
						unexpectedField: true,
					},
				} as never,
			),
		);
	});

	it("exports createJiraToolDefinitions returning all 10 tool definitions", () => {
		const defs = createJiraToolDefinitions({
			baseUrl: "https://jira.example.com",
			tokenFile: "/tmp/unused-jira-token",
		});
		assert.deepEqual(
			defs.map((d) => d.name),
			[...EXPECTED_TOOLS],
		);
	});

	it("resolves deferred exposure + jira namespace when codemode or tool_search is active, and direct otherwise", async () => {
		assert.equal(resolveJiraToolExposure(["read", "codemode"]), "deferred");
		assert.equal(resolveJiraToolExposure(["read", "tool_search"]), "deferred");
		assert.equal(resolveJiraToolExposure(["read", "bash", "edit", "write"]), "direct");

		// Simulate real pi: getActiveTools() throws at extension load, succeeds at session_start
		const host = createFakeHost();
		let runtimeBound = false;
		let activeTools = ["read", "bash", "codemode"];
		const pi = host.pi as unknown as {
			getActiveTools: () => string[];
			setActiveTools: (names: string[]) => void;
		};
		pi.getActiveTools = () => {
			if (!runtimeBound) {
				throw new Error("Extension runtime not initialized");
			}
			return [...activeTools];
		};
		pi.setActiveTools = (names: string[]) => {
			activeTools = [...names];
		};

		jiraExtension(host.pi, {
			baseUrl: "https://jira.example.com",
			tokenFile: "/tmp/unused",
		});
		assert.equal(host.tools.size, 0, "must defer registration when getActiveTools() throws at load");

		runtimeBound = true;
		await host.fire("session_start", {});
		assert.equal(host.toolOrder.length, 10);
		for (const name of EXPECTED_TOOLS) {
			const tool = host.tools.get(name)!;
			assert.equal(tool.exposure, "deferred", `${name} must use deferred exposure when codemode is active`);
			assert.deepEqual(tool.namespace, JIRA_NAMESPACE);
		}

		// Repeated session_start / before_agent_start with unchanged exposure is a no-op
		await host.fire("session_start", {});
		await host.fire("before_agent_start", {});
		assert.equal(host.toolOrder.length, 10, "memoized exposure must not re-register on unchanged turns");

		// Switching to tool_search only keeps deferred exposure (no re-registration)
		activeTools = ["read", "tool_search"];
		await host.fire("before_agent_start", {});
		assert.equal(host.toolOrder.length, 10);

		// Switching off both codemode and tool_search re-registers with direct exposure
		activeTools = ["read", "bash"];
		await host.fire("before_agent_start", {});
		assert.equal(host.toolOrder.length, 20);
		for (const name of EXPECTED_TOOLS) {
			const tool = host.tools.get(name)!;
			assert.equal(tool.exposure, "direct", `${name} must fall back to direct when neither codemode nor tool_search is active`);
			assert.equal(tool.namespace, undefined);
		}

		// Switching codemode back on removes previously direct jira_* tools from activeTools
		activeTools = ["read", "bash", "codemode", ...EXPECTED_TOOLS];
		await host.fire("before_agent_start", {});
		assert.equal(host.toolOrder.length, 30);
		for (const name of EXPECTED_TOOLS) {
			assert.equal(host.tools.get(name)!.exposure, "deferred");
			assert.equal(activeTools.includes(name), false, `${name} must be pruned from activeTools when switching back to deferred`);
		}
	});
});

describe("pi jira extension: happy paths", () => {
	it("exercises happy paths for all 10 tools with stubbed fetchImpl and temp token file", async () => {
		await withTempDir(async (dir) => {
			const tokenFile = await writeTokenFile(dir, "pat-pi-test-token-123\n");
			const requests: Array<{
				path: string;
				search: string;
				method: string;
				authHeader: string | undefined;
				body: unknown;
			}> = [];

			const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
				const parsedUrl = new URL(String(url));
				const method = init?.method || "GET";
				const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
				const headers = (init?.headers ?? {}) as Record<string, string>;
				requests.push({
					path: parsedUrl.pathname,
					search: parsedUrl.search,
					method,
					authHeader: headers.Authorization,
					body,
				});

				if (parsedUrl.pathname === "/rest/api/2/myself") {
					return makeResponse({ body: { displayName: "Tester", name: "tester", active: true } });
				}
				if (parsedUrl.pathname === "/rest/api/2/serverInfo") {
					return makeResponse({ body: { serverTitle: "Test Jira", version: "9.12.1" } });
				}
				if (parsedUrl.pathname === "/rest/api/2/issue/PROJ-10" && method === "GET") {
					return makeResponse({
						body: {
							key: "PROJ-10",
							fields: { summary: "Sample issue", status: { name: "Open" }, issuetype: { name: "Task" } },
						},
					});
				}
				if (parsedUrl.pathname === "/rest/api/2/search" && method === "POST") {
					return makeResponse({
						body: {
							startAt: 0,
							total: 1,
							issues: [{ key: "PROJ-10", fields: { summary: "Found", status: { name: "Open" } } }],
						},
					});
				}
				if (parsedUrl.pathname === "/rest/api/2/issue/PROJ-10/comment" && method === "GET") {
					return makeResponse({
						body: {
							startAt: 0,
							total: 1,
							comments: [{ id: "101", author: { displayName: "Tester" }, body: "Hello" }],
						},
					});
				}
				if (parsedUrl.pathname === "/rest/api/2/issue/PROJ-10/comment" && method === "POST") {
					return makeResponse({
						status: 201,
						body: { id: "102", author: { displayName: "Tester" } },
					});
				}
				if (parsedUrl.pathname === "/rest/api/2/issue/PROJ-10/transitions" && method === "GET") {
					return makeResponse({
						body: {
							transitions: [{ id: "31", name: "Done", to: { name: "Closed" } }],
						},
					});
				}
				if (parsedUrl.pathname === "/rest/api/2/issue/PROJ-10/transitions" && method === "POST") {
					return makeResponse({ status: 204, statusText: "No Content" });
				}
				if (parsedUrl.pathname === "/rest/api/2/project/PROJ" && method === "GET") {
					return makeResponse({ body: { key: "PROJ", name: "Project One", projectTypeKey: "software" } });
				}
				if (parsedUrl.pathname === "/rest/api/2/project" && method === "GET") {
					return makeResponse({ body: [{ key: "PROJ", name: "Project One", projectTypeKey: "software" }] });
				}
				if (parsedUrl.pathname === "/rest/api/2/issue" && method === "POST") {
					return makeResponse({ status: 201, body: { id: "5001", key: "PROJ-11" } });
				}
				if (parsedUrl.pathname === "/rest/api/2/issue/PROJ-10" && method === "PUT") {
					return makeResponse({ status: 204, statusText: "No Content" });
				}

				throw new Error(`Unexpected request: ${method} ${parsedUrl.pathname}`);
			}) as typeof fetch;

			const host = createFakeHost();
			jiraExtension(host.pi, {
				baseUrl: "https://jira.example.com/",
				tokenFile,
				fetchImpl,
			});

			const authRes = (await host.callTool("jira_check_auth", {})) as {
				content: Array<{ type: string; text: string }>;
				details: Record<string, unknown>;
				isError?: boolean;
			};
			assert.notEqual(authRes.isError, true);
			assert.match(authRes.content[0].text, /Jira Connection Verified/);
			assert.match(authRes.content[0].text, /Tester/);
			assert.equal(authRes.details.ok, true);

			const issueRes = await host.callTool("jira_get_issue", {
				issueKey: "proj-10",
				fields: ["summary", "status"],
				expand: "changelog",
			});
			assert.match(
				issueRes.content[0].text!,
				/\[PROJ-10\]\(https:\/\/jira\.example\.com\/browse\/PROJ-10\): Sample issue/,
			);

			const searchRes = await host.callTool("jira_search", {
				jql: "project = PROJ",
				startAt: 0,
				maxResults: 10,
			});
			assert.match(searchRes.content[0].text!, /Showing issues 1–1 of 1:/);

			const commentsRes = await host.callTool("jira_get_comments", { issueKey: "proj-10" });
			assert.match(commentsRes.content[0].text!, /Comment #101 — Tester/);

			const transitionsRes = await host.callTool("jira_get_transitions", { issueKey: "proj-10" });
			assert.match(transitionsRes.content[0].text!, /\*\*31\*\*: Done -> Closed/);

			const singleProjRes = await host.callTool("jira_get_project", { projectKey: "proj" });
			assert.match(
				singleProjRes.content[0].text!,
				/\[PROJ\]\(https:\/\/jira\.example\.com\/browse\/PROJ\): Project One/,
			);

			const listProjRes = await host.callTool("jira_get_project", {});
			assert.match(listProjRes.content[0].text!, /Found 1 Jira project\(s\):/);

			const addCommentRes = await host.callTool("jira_add_comment", {
				issueKey: "proj-10",
				body: "Closing now",
				visibilityType: "role",
				visibilityValue: "Developers",
			});
			assert.match(addCommentRes.content[0].text!, /Added comment #102 to \[PROJ-10\]/);

			const transitionRes = await host.callTool("jira_transition_issue", {
				issueKey: "proj-10",
				transitionName: "done",
				comment: "Resolved",
				resolution: "Fixed",
			});
			assert.match(transitionRes.content[0].text!, /Transitioned \[PROJ-10\].*Done \(id: 31\)/);

			const createRes = await host.callTool("jira_create_issue", {
				projectKey: "proj",
				issueType: "Sub-task",
				summary: "New subtask",
				priority: "High",
				assignee: null,
				labels: ["backend"],
				components: ["API"],
				parentKey: "proj-10",
				extraFields: { customfield_100: "val" },
			});
			assert.match(createRes.content[0].text!, /Created Jira issue \[PROJ-11\].*\(id: 5001\)/);

			const updateRes = await host.callTool("jira_update_issue", {
				issueKey: "proj-10",
				summary: "Updated title",
				assignee: null,
				labels: ["triage"],
			});
			assert.match(updateRes.content[0].text!, /Updated Jira issue \[PROJ-10\].*\(fields: summary, assignee, labels\)/);

			for (const req of requests) {
				assert.equal(req.authHeader, "Bearer pat-pi-test-token-123");
			}

			const createReq = requests.find((r) => r.path === "/rest/api/2/issue" && r.method === "POST");
			assert.deepEqual(createReq?.body, {
				fields: {
					customfield_100: "val",
					project: { key: "PROJ" },
					issuetype: { name: "Sub-task" },
					summary: "New subtask",
					priority: { name: "High" },
					assignee: null,
					labels: ["backend"],
					components: [{ name: "API" }],
					parent: { key: "PROJ-10" },
				},
			});

			const updateReq = requests.find((r) => r.path === "/rest/api/2/issue/PROJ-10" && r.method === "PUT");
			assert.deepEqual(updateReq?.body, {
				fields: {
					summary: "Updated title",
					assignee: null,
					labels: ["triage"],
				},
			});
		});
	});
});

describe("pi jira extension: error handling and token redaction", () => {
	it("returns isError: true with details.error and redacts token across all 10 tools on 500 errors", async () => {
		await withTempDir(async (dir) => {
			const token = "secret-pi-failure-token-999";
			const tokenFile = await writeTokenFile(dir, `${token}\n`);

			const host = createFakeHost();
			jiraExtension(host.pi, {
				baseUrl: "https://jira.example.com",
				tokenFile,
				fetchImpl: (async () =>
					makeResponse({
						status: 500,
						statusText: "Internal Server Error",
						body: { errorMessages: [`Boom ${token}`] },
					})) as typeof fetch,
			});

			const invocations: Array<[string, Record<string, unknown>]> = [
				["jira_check_auth", {}],
				["jira_get_issue", { issueKey: "PROJ-1" }],
				["jira_search", { jql: "project = PROJ" }],
				["jira_get_comments", { issueKey: "PROJ-1" }],
				["jira_get_transitions", { issueKey: "PROJ-1" }],
				["jira_get_project", { projectKey: "PROJ" }],
				["jira_add_comment", { issueKey: "PROJ-1", body: "hi" }],
				["jira_transition_issue", { issueKey: "PROJ-1", transitionId: "11" }],
				["jira_create_issue", { projectKey: "PROJ", issueType: "Task", summary: "Test" }],
				["jira_update_issue", { issueKey: "PROJ-1", summary: "Test" }],
			];

			for (const [name, args] of invocations) {
				const res = (await host.callTool(name, args)) as {
					content: Array<{ type: string; text: string }>;
					details: { error?: string };
					isError?: boolean;
				};
				assert.equal(res.isError, true, `${name} must return isError: true`);
				assert.match(res.content[0].text, /500 Internal Server Error/, `${name} must report status`);
				assert.equal(res.details.error, res.content[0].text, `${name} details.error must match message`);
				assert.doesNotMatch(res.content[0].text, /secret-pi-failure-token-999/, `${name} must redact token in text`);
				assert.doesNotMatch(
					JSON.stringify(res.details),
					/secret-pi-failure-token-999/,
					`${name} must redact token in details`,
				);
			}
		});
	});

	it("refuses to follow a Jira redirect without leaking the token or Location target", async () => {
		await withTempDir(async (dir) => {
			const token = "secret-pi-redirect-token-321";
			const tokenFile = await writeTokenFile(dir, `${token}\n`);
			const location = "https://redirected.example/secret-location-target";
			let fetchCalls = 0;
			const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
				fetchCalls += 1;
				assert.equal(String(url), "http://10.0.0.1/rest/api/2/project/PROJ");
				assert.equal(init?.redirect, "manual");
				return {
					status: 302,
					statusText: "Found",
					ok: false,
					redirected: false,
					body: { cancel: async () => {} },
					headers: {
						get(name: string) {
							return name.toLowerCase() === "location" ? location : null;
						},
					},
					async text() {
						return `redirect body ${token}`;
					},
				} as unknown as Response;
			}) as typeof fetch;

			const error = await getRejectionError(
				jiraRequest("/project/PROJ", { baseUrl: "http://10.0.0.1", tokenFile, fetchImpl }),
			);
			const message = error instanceof Error ? error.message : String(error);
			assert.equal(fetchCalls, 1);
			assert.match(message, /redirect/i);
			assert.equal(message.includes(token), false);
			assert.equal(message.includes(location), false);
			assert.equal(serializeFullError(error).includes(token), false);
			assert.equal(serializeFullError(error).includes(location), false);
		});
	});

	it("still requests a configured internal Jira base URL once", async () => {
		await withTempDir(async (dir) => {
			const tokenFile = await writeTokenFile(dir, "pat-internal-token\n");
			const requests: string[] = [];
			const fetchImpl = (async (url: string | URL) => {
				requests.push(String(url));
				return makeResponse({ body: { key: "PROJ", name: "Internal Project" } });
			}) as typeof fetch;
			const result = await jiraRequest("/project/PROJ", {
				baseUrl: "http://10.0.0.1",
				tokenFile,
				fetchImpl,
			});
			assert.deepEqual(result, { key: "PROJ", name: "Internal Project" });
			assert.deepEqual(requests, ["http://10.0.0.1/rest/api/2/project/PROJ"]);
		});
	});

	it("returns isError: true on client-side validation and missing token file errors", async () => {
		await withTempDir(async (dir) => {
			const tokenFile = await writeTokenFile(dir, "pat-valid-token\n");
			const host = createFakeHost();
			jiraExtension(host.pi, {
				baseUrl: "https://jira.example.com",
				tokenFile,
				fetchImpl: (async () => {
					throw new Error("should not reach fetch on validation error");
				}) as typeof fetch,
			});

			const badKeyRes = (await host.callTool("jira_get_issue", { issueKey: "invalid" })) as {
				content: Array<{ type: string; text: string }>;
				details: { error?: string };
				isError?: boolean;
			};
			assert.equal(badKeyRes.isError, true);
			assert.match(badKeyRes.content[0].text, /Invalid issue key/);
			assert.match(badKeyRes.details.error ?? "", /Invalid issue key/);

			const badUpdateRes = (await host.callTool("jira_update_issue", { issueKey: "PROJ-1" })) as {
				content: Array<{ type: string; text: string }>;
				details: { error?: string };
				isError?: boolean;
			};
			assert.equal(badUpdateRes.isError, true);
			assert.match(badUpdateRes.content[0].text, /At least one field/);

			const emptyJqlRes = (await host.callTool("jira_search", { jql: "   " })) as {
				content: Array<{ type: string; text: string }>;
				details: { error?: string };
				isError?: boolean;
			};
			assert.equal(emptyJqlRes.isError, true);
			assert.match(emptyJqlRes.content[0].text, /JQL query must be a non-empty string/);

			// Missing token file triggers at execution time with isError: true
			const missingHost = createFakeHost();
			jiraExtension(missingHost.pi, {
				baseUrl: "https://jira.example.com",
				tokenFile: path.join(dir, "missing-token"),
			});
			const missingRes = (await missingHost.callTool("jira_check_auth", {})) as {
				content: Array<{ type: string; text: string }>;
				details: { error?: string };
				isError?: boolean;
			};
			assert.equal(missingRes.isError, true);
			assert.match(missingRes.content[0].text, /Jira token file not accessible/);
		});
	});
});

const SAFE_INVALID_BASE_URL_MESSAGE =
	"Invalid Jira base URL. Set JIRA_BASE_URL or pass baseUrl as a valid HTTP(S) URL without userinfo, query strings, or fragments.";
const MALFORMED_BASE_URL = "https://dummy-user:dummy-password@jira.example.com:bad-port/dummy-secret";
const MALFORMED_BASE_URL_SENTINELS = ["dummy-user", "dummy-password", "bad-port", "dummy-secret"];
const TRAILING_ESC_BASE_URL = "https://dummy-private.jira.example.com:8443\u001b";
const TRAILING_ESC_SENTINELS = ["dummy-private", "8443"];

function assertNoBaseUrlSecrets(serialized: string, rawBaseUrl: string, sentinels: string[] = []) {
	const escapedRawBaseUrl = JSON.stringify(rawBaseUrl).slice(1, -1);
	for (const sentinel of new Set([rawBaseUrl, escapedRawBaseUrl, ...sentinels])) {
		assert.equal(serialized.includes(sentinel), false, `base URL error leaked sentinel: ${sentinel}`);
	}
}

function assertSafeInvalidBaseUrlMessage(message: string, rawBaseUrl: string, sentinels: string[] = []) {
	assert.equal(message, SAFE_INVALID_BASE_URL_MESSAGE);
	assert.match(message, /JIRA_BASE_URL/);
	assert.match(message, /baseUrl/);
	assert.match(message, /HTTP\(S\)/);
	assert.match(message, /userinfo/);
	assert.match(message, /query strings/);
	assert.match(message, /fragments/);
	assertNoBaseUrlSecrets(message, rawBaseUrl, sentinels);
}

function serializeFullError(error: unknown): string {
	if (error === null || (typeof error !== "object" && typeof error !== "function")) {
		return String(error);
	}
	return JSON.stringify(error, Object.getOwnPropertyNames(error)) ?? String(error);
}

function assertSafeInvalidBaseUrlError(error: unknown, rawBaseUrl: string, sentinels: string[] = []) {
	const serialized = serializeFullError(error);
	assertNoBaseUrlSecrets(serialized, rawBaseUrl, sentinels);
	assertSafeInvalidBaseUrlMessage(error instanceof Error ? error.message : String(error), rawBaseUrl, sentinels);
}

async function getRejectionError(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	assert.fail("Expected the Jira request to reject");
}

async function getRejectionMessage(promise: Promise<unknown>): Promise<string> {
	const error = await getRejectionError(promise);
	return error instanceof Error ? error.message : String(error);
}

describe("pi jira extension: base URL validation hardening", () => {
	it("getConfig trims JIRA_BASE_URL before stripping trailing slashes without changing tokenFile handling", () => {
		const JIRA_BASE_URL = " \r\nhttps://jira.example.com/context/ \t\n";
		assert.deepEqual(
			getConfig({ JIRA_BASE_URL, JIRA_TOKEN_FILE: " /tmp/jira-token \r\n" }),
			{ baseUrl: "https://jira.example.com/context", tokenFile: "/tmp/jira-token" },
		);
		assert.deepEqual(getConfig({ JIRA_BASE_URL }), {
			baseUrl: "https://jira.example.com/context",
			tokenFile: DEFAULT_TOKEN_FILE,
		});
	});

	it("R1: malformed URL errors never echo credentials or secrets at direct and tool seams", async (t) => {
		await withTempDir(async (dir) => {
			const missingTokenFile = path.join(dir, "missing-token");

			await t.test("createJiraClient throws a fixed actionable error", () => {
				const client = createJiraClient({ baseUrl: MALFORMED_BASE_URL, tokenFile: missingTokenFile });
				assert.throws(
					() => client.getBaseUrl(),
					(error: unknown) => {
						assertSafeInvalidBaseUrlError(error, MALFORMED_BASE_URL, MALFORMED_BASE_URL_SENTINELS);
						return true;
					},
				);
			});

			await t.test("jiraRequest rejects safely before token access or fetch", async () => {
				let fetchCalls = 0;
				const fetchImpl = (async () => {
					fetchCalls += 1;
					throw new Error("unexpected fetch");
				}) as typeof fetch;
				const error = await getRejectionError(
					jiraRequest("/project", {
						baseUrl: MALFORMED_BASE_URL,
						tokenFile: missingTokenFile,
						fetchImpl,
					}),
				);
				assertSafeInvalidBaseUrlError(error, MALFORMED_BASE_URL, MALFORMED_BASE_URL_SENTINELS);
				assert.doesNotMatch(error instanceof Error ? error.message : String(error), /token file/i);
				assert.equal(fetchCalls, 0);
			});

			await t.test("tool content and complete details are safe and actionable", async () => {
				let fetchCalls = 0;
				const fetchImpl = (async () => {
					fetchCalls += 1;
					throw new Error("unexpected fetch");
				}) as typeof fetch;
				const host = createFakeHost();
				jiraExtension(host.pi, {
					baseUrl: MALFORMED_BASE_URL,
					tokenFile: missingTokenFile,
					fetchImpl,
				});
				const result = (await host.callTool("jira_get_project", { projectKey: "PROJ" })) as {
					content: Array<{ type: string; text: string }>;
					details: { error?: string };
					isError?: boolean;
				};
				assert.equal(result.isError, true);
				assertSafeInvalidBaseUrlMessage(
					result.content[0].text,
					MALFORMED_BASE_URL,
					MALFORMED_BASE_URL_SENTINELS,
				);
				assert.equal(result.details.error, result.content[0].text);
				assertNoBaseUrlSecrets(
					JSON.stringify(result.details),
					MALFORMED_BASE_URL,
					MALFORMED_BASE_URL_SENTINELS,
				);
				assertNoBaseUrlSecrets(JSON.stringify(result), MALFORMED_BASE_URL, MALFORMED_BASE_URL_SENTINELS);
				assert.doesNotMatch(JSON.stringify(result), /token file/i);
				assert.equal(fetchCalls, 0);
			});
		});
	});

	it("R1 follow-up: trailing ESC fails before token access without leaking error.input", async (t) => {
		await withTempDir(async (dir) => {
			const tokenFile = await writeTokenFile(dir, "pat-valid-token\n");
			const missingTokenFile = path.join(dir, "missing-token");
			assert.equal(TRAILING_ESC_BASE_URL.charCodeAt(TRAILING_ESC_BASE_URL.length - 1), 0x1b);

			for (const source of ["env", "explicit baseUrl"] as const) {
				await t.test(source, async () => {
					let fetchCalls = 0;
					const fetchImpl = (async () => {
						fetchCalls += 1;
						throw new Error("unexpected fetch");
					}) as typeof fetch;
					const options = {
						tokenFile,
						fetchImpl,
						...(source === "env"
							? { env: { JIRA_BASE_URL: TRAILING_ESC_BASE_URL } }
							: { baseUrl: TRAILING_ESC_BASE_URL }),
					};

					// A valid token reproduces the reviewed deferred-construction leak: the base
					// parse strips ESC, then the endpoint parse throws with the raw URL in .input.
					const error = await getRejectionError(jiraRequest("/project", options));
					assertSafeInvalidBaseUrlError(error, TRAILING_ESC_BASE_URL, TRAILING_ESC_SENTINELS);
					assert.equal(fetchCalls, 0);

					// A nonexistent token path proves the fixed error precedes credential I/O.
					const beforeTokenError = await getRejectionError(
						jiraRequest("/project", { ...options, tokenFile: missingTokenFile }),
					);
					assertSafeInvalidBaseUrlError(beforeTokenError, TRAILING_ESC_BASE_URL, TRAILING_ESC_SENTINELS);
					assert.doesNotMatch(
						beforeTokenError instanceof Error ? beforeTokenError.message : String(beforeTokenError),
						/token file/i,
					);
					assert.equal(fetchCalls, 0);
				});
			}
		});
	});

	it("R1/R2 follow-up: controls before trailing slashes are rejected identically at both base URL seams", async (t) => {
		await withTempDir(async (dir) => {
			const tokenFile = await writeTokenFile(dir, "pat-valid-token\n");
			const cases = [
				{ name: "tab", rawBaseUrl: "https://jira.example.com/context\t/" },
				{ name: "newline", rawBaseUrl: "https://jira.example.com/context\n//" },
				{ name: "ESC", rawBaseUrl: "https://jira.example.com/context\u001b///" },
			];
			const sentinels = ["jira.example.com", "context"];

			for (const source of ["env", "explicit baseUrl"] as const) {
				for (const { name, rawBaseUrl } of cases) {
					await t.test(`${source}: ${name} before trailing slash(es)`, async () => {
						const label = `${source}: ${name}`;
						let fetchCalls = 0;
						const fetchImpl = (async () => {
							fetchCalls += 1;
							return makeResponse({ body: { key: "PROJ-1", name: "Project One" } });
						}) as typeof fetch;
						const options = {
							tokenFile,
							fetchImpl,
							...(source === "env"
								? { env: { JIRA_BASE_URL: rawBaseUrl } }
								: { baseUrl: rawBaseUrl }),
						};

						const direct = await withCountedReads(tokenFile, async () => {
							try {
								await jiraRequest("/project", options);
								return null;
							} catch (error) {
								return error;
							}
						});
						assert.equal(direct.reads, 0, `${label}: direct request read the token`);
						assert.equal(fetchCalls, 0, `${label}: direct request fetched`);
						assertSafeInvalidBaseUrlError(direct.result, rawBaseUrl, sentinels);

						const host = createFakeHost();
						jiraExtension(host.pi, options);
						const tool = await withCountedReads(tokenFile, () =>
							host.callTool("jira_get_project", { projectKey: "PROJ" }),
						);
						assert.equal(tool.reads, 0, `${label}: tool read the token`);
						assert.equal(fetchCalls, 0, `${label}: tool fetched`);
						const result = tool.result as {
							content: Array<{ type: string; text: string }>;
							details: { error?: string };
							isError?: boolean;
						};
						assert.equal(result.isError, true, label);
						assertSafeInvalidBaseUrlMessage(result.content[0].text, rawBaseUrl, sentinels);
						assert.equal(result.details.error, result.content[0].text, label);
						assertNoBaseUrlSecrets(JSON.stringify(result.details), rawBaseUrl, sentinels);
						assertNoBaseUrlSecrets(JSON.stringify(result), rawBaseUrl, sentinels);
					});
				}
			}
		});
	});

	it("R1/R2 follow-up: surrounding whitespace behaves exactly like the trimmed base URL", async (t) => {
		await withTempDir(async (dir) => {
			const tokenFile = await writeTokenFile(dir, "pat-valid-token\n");
			const validBaseUrl = "https://jira.example.com/context";
			const whitespaceCases = [
				{ name: "leading/trailing CRLF", leading: " \r\n", trailing: " \r\n" },
				{ name: "leading/trailing LF", leading: " \n", trailing: " \n" },
				{ name: "leading/trailing tab", leading: " \t", trailing: " \t" },
				{ name: "mixed surrounding whitespace with trailing slash", leading: " \r\n", trailing: "/ \t\n" },
			];

			for (const source of ["env", "explicit baseUrl"] as const) {
				for (const { name, leading, trailing } of whitespaceCases) {
					await t.test(`${source}: ${name}`, async () => {
						const rawBaseUrl = `${leading}${validBaseUrl}${trailing}`;
						const requests: string[] = [];
						let fetchCalls = 0;
						const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
							fetchCalls += 1;
							requests.push(String(url));
							const headers = (init?.headers ?? {}) as Record<string, string>;
							assert.equal(headers.Authorization, "Bearer pat-valid-token");
							return makeResponse({ body: { key: "PROJ-1", name: "Project One" } });
						}) as typeof fetch;
						const options = {
							tokenFile,
							fetchImpl,
							...(source === "env"
								? { env: { JIRA_BASE_URL: rawBaseUrl } }
								: { baseUrl: rawBaseUrl }),
						};

						const { result, reads } = await withCountedReads(tokenFile, () =>
							jiraRequest("/project", options),
						);
						assert.deepEqual(result, { key: "PROJ-1", name: "Project One" });
						assert.equal(reads, 1, "the token file must be read exactly once");
						assert.equal(fetchCalls, 1, "the request must fetch exactly once");
						assert.deepEqual(requests, [`${validBaseUrl}/rest/api/2/project`]);
					});
				}
			}
		});
	});

	it("R1 follow-up: every non-trimmable C0 control remains rejected before token access or fetch", async () => {
		await withTempDir(async (dir) => {
			const missingTokenFile = path.join(dir, "missing-token");
			const controls = Array.from({ length: 0x20 }, (_, code) => String.fromCharCode(code)).filter(
				(character) => character.trim() !== "",
			);
			assert.ok(controls.includes("\u001b"));

			for (const source of ["env", "explicit baseUrl"] as const) {
				for (const control of controls) {
					for (const placement of ["trailing", "embedded"] as const) {
						const rawBaseUrl =
							placement === "trailing"
								? `https://dummy-private.jira.example.com/${control}`
								: `https://dummy-private.jira.example.com/${control}context`;
						let fetchCalls = 0;
						const fetchImpl = (async () => {
							fetchCalls += 1;
							throw new Error("unexpected fetch");
						}) as typeof fetch;
						const options = {
							tokenFile: missingTokenFile,
							fetchImpl,
							...(source === "env"
								? { env: { JIRA_BASE_URL: rawBaseUrl } }
								: { baseUrl: rawBaseUrl }),
						};
						const error = await getRejectionError(jiraRequest("/project", options));
						const label = `${source} ${placement} U+${control.charCodeAt(0).toString(16).padStart(4, "0")}`;
						assert.equal(
							error instanceof Error ? error.message : String(error),
							SAFE_INVALID_BASE_URL_MESSAGE,
							label,
						);
						assertSafeInvalidBaseUrlError(error, rawBaseUrl, ["dummy-private"]);
						assert.doesNotMatch(error instanceof Error ? error.message : String(error), /token file/i);
						assert.equal(fetchCalls, 0, label);
					}
				}
			}
		});
	});

	it("R2: empty trailing query and fragment delimiters fail safely before token access or fetch", async (t) => {
		await withTempDir(async (dir) => {
			const missingTokenFile = path.join(dir, "missing-token");
			for (const rawBaseUrl of [
				"https://jira.example.com/dummy-secret?",
				"https://jira.example.com/dummy-secret#",
			]) {
				await t.test(rawBaseUrl.endsWith("?") ? "trailing ?" : "trailing #", async () => {
					let fetchCalls = 0;
					const fetchImpl = (async () => {
						fetchCalls += 1;
						throw new Error("unexpected fetch");
					}) as typeof fetch;
					const message = await getRejectionMessage(
						jiraRequest("/project", { baseUrl: rawBaseUrl, tokenFile: missingTokenFile, fetchImpl }),
					);
					assertSafeInvalidBaseUrlMessage(message, rawBaseUrl, ["dummy-secret"]);
					assert.doesNotMatch(message, /token file/i);
					assert.equal(fetchCalls, 0);

					const host = createFakeHost();
					jiraExtension(host.pi, { baseUrl: rawBaseUrl, tokenFile: missingTokenFile, fetchImpl });
					const result = (await host.callTool("jira_get_project", { projectKey: "PROJ" })) as {
						content: Array<{ type: string; text: string }>;
						details: { error?: string };
						isError?: boolean;
					};
					assert.equal(result.isError, true);
					assertSafeInvalidBaseUrlMessage(result.content[0].text, rawBaseUrl, ["dummy-secret"]);
					assertNoBaseUrlSecrets(JSON.stringify(result.details), rawBaseUrl, ["dummy-secret"]);
					assertNoBaseUrlSecrets(JSON.stringify(result), rawBaseUrl, ["dummy-secret"]);
					assert.equal(fetchCalls, 0);
				});
			}
		});
	});

	it("R2 positive control: nonempty literal delimiters were already rejected before I/O without echo", async (t) => {
		await withTempDir(async (dir) => {
			const missingTokenFile = path.join(dir, "missing-token");
			const cases = [
				{
					name: "nonempty query",
					rawBaseUrl: "https://jira.example.com/dummy-secret?dummy-query=secret",
					sentinels: ["dummy-secret", "dummy-query"],
				},
				{
					name: "nonempty fragment",
					rawBaseUrl: "https://jira.example.com/dummy-secret#dummy-fragment",
					sentinels: ["dummy-secret", "dummy-fragment"],
				},
			];
			for (const { name, rawBaseUrl, sentinels } of cases) {
				await t.test(name, async () => {
					let fetchCalls = 0;
					const fetchImpl = (async () => {
						fetchCalls += 1;
						throw new Error("unexpected fetch");
					}) as typeof fetch;
					const message = await getRejectionMessage(
						jiraRequest("/project", { baseUrl: rawBaseUrl, tokenFile: missingTokenFile, fetchImpl }),
					);
					assert.match(message, /Invalid Jira base URL/i);
					assertNoBaseUrlSecrets(message, rawBaseUrl, sentinels);
					assert.doesNotMatch(message, /token file/i);
					assert.equal(fetchCalls, 0);
				});
			}
		});
	});

	it("positive control: HTTP(S) context paths preserve encoded data, endpoint suffixes, and request queries", async () => {
		await withTempDir(async (dir) => {
			const tokenFile = await writeTokenFile(dir, "pat-valid-token\n");
			const requests: string[] = [];
			const fetchImpl = (async (url: string | URL) => {
				requests.push(String(url));
				return makeResponse({ body: { key: "PROJ-1", fields: {} } });
			}) as typeof fetch;
			const httpClient = createJiraClient({
				baseUrl: "http://jira.example.com/context/%3F/%23/",
				tokenFile,
				fetchImpl,
			});
			await httpClient.getIssue("PROJ-1", { fields: ["summary"], expand: "changelog" });
			await jiraRequest("search", {
				baseUrl: "https://jira.example.com/root/%3F/%23",
				tokenFile,
				fetchImpl,
				query: { jql: "project = PROJ", startAt: 0 },
			});
			assert.deepEqual(requests, [
				"http://jira.example.com/context/%3F/%23/rest/api/2/issue/PROJ-1?fields=summary&expand=changelog",
				"https://jira.example.com/root/%3F/%23/rest/api/2/search?jql=project+%3D+PROJ&startAt=0",
			]);
		});
	});
});

describe("pi jira extension: TUI renderers", () => {
	it("renders tool calls and collapsed/expanded/error/partial results cleanly", () => {
		const host = createFakeHost();
		jiraExtension(host.pi, {
			baseUrl: "https://jira.example.com",
			tokenFile: "/tmp/unused",
		});

		const theme = host.ctx.ui.theme as never;
		const tool = host.tools.get("jira_get_issue")!;
		const renderCall = tool.renderCall as (args: Record<string, unknown>, theme: never) => { render: (w: number) => string[] };
		const renderResult = tool.renderResult as (
			result: Record<string, unknown>,
			options: { expanded: boolean; isPartial: boolean },
			theme: never,
			context?: { isError?: boolean },
		) => { render: (w: number) => string[] };

		const callComp = renderCall({ issueKey: "proj-10" }, theme);
		assert.match(callComp.render(80).join("\n"), /jira_get_issue PROJ-10/);

		const partialComp = renderResult(
			{ content: [{ type: "text", text: "" }], details: {} },
			{ expanded: false, isPartial: true },
			theme,
		);
		assert.match(partialComp.render(80).join("\n"), /Querying Jira/);

		const errorComp = renderResult(
			{ content: [{ type: "text", text: "Boom" }], details: { error: "Boom" }, isError: true },
			{ expanded: false, isPartial: false },
			theme,
		);
		assert.match(errorComp.render(80).join("\n"), /Error: Boom/);

		const fgCalls: Array<{ color: string; text: string }> = [];
		const spyTheme = {
			fg: (color: string, text: string) => {
				fgCalls.push({ color, text });
				return `[${color}:${text}]`;
			},
			bg: (_color: string, text: string) => text,
			bold: (text: string) => text,
		} as never;

		const preExecErrorComp = renderResult(
			{ content: [{ type: "text", text: "Validation failed" }], details: undefined },
			{ expanded: false, isPartial: false },
			spyTheme,
			{ isError: true },
		);
		const preExecOut = preExecErrorComp.render(80).join("\n");
		assert.match(preExecOut, /\[error:Error: Validation failed\]/);
		assert.doesNotMatch(preExecOut, /✓/);
		assert.ok(fgCalls.some((c) => c.color === "error"));
		assert.equal(
			fgCalls.some((c) => c.color === "success"),
			false,
		);

		fgCalls.length = 0;
		const emptyPreExecErrorComp = renderResult(
			{ content: [{ type: "text", text: "" }], details: undefined },
			{ expanded: false, isPartial: false },
			spyTheme,
			{ isError: true },
		);
		const emptyPreExecOut = emptyPreExecErrorComp.render(80).join("\n");
		assert.match(emptyPreExecOut, /\[error:Error: Unknown error\]/);
		assert.doesNotMatch(emptyPreExecOut, /✓/);

		const collapsedComp = renderResult(
			{ content: [{ type: "text", text: "Line 1\nLine 2\nLine 3" }], details: { ok: true } },
			{ expanded: false, isPartial: false },
			theme,
		);
		const collapsedOut = collapsedComp.render(80).join("\n");
		assert.match(collapsedOut, /✓ Line 1/);
		assert.match(collapsedOut, /\(2 more lines\)/);

		const expandedComp = renderResult(
			{ content: [{ type: "text", text: "Line 1\nLine 2\nLine 3" }], details: { ok: true } },
			{ expanded: true, isPartial: false },
			theme,
		);
		assert.match(expandedComp.render(80).join("\n"), /Line 1[\s\S]*Line 2[\s\S]*Line 3/);
	});
});

describe("pi jira extension: output truncation", () => {
	it("bounds oversized responses exceeding DEFAULT_MAX_LINES and DEFAULT_MAX_BYTES", async () => {
		await withTempDir(async (dir) => {
			const tokenFile = await writeTokenFile(dir, "pat-truncate-token\n");

			const manyTransitions = Array.from({ length: DEFAULT_MAX_LINES + 250 }, (_, i) => ({
				id: String(i + 1),
				name: "T",
			}));
			const largeIssues = Array.from({ length: 50 }, (_, i) => ({
				key: `PROJ-${i + 1}`,
				fields: {
					summary: `Summary ${i + 1} ${"x".repeat(1200)}`,
					status: { name: "Open" },
					issuetype: { name: "Task" },
				},
			}));

			const host = createFakeHost();
			jiraExtension(host.pi, {
				baseUrl: "https://jira.example.com",
				tokenFile,
				fetchImpl: (async (url: string | URL) => {
					const parsed = new URL(String(url));
					if (parsed.pathname === "/rest/api/2/issue/PROJ-99/transitions") {
						return makeResponse({ body: { transitions: manyTransitions } });
					}
					if (parsed.pathname === "/rest/api/2/search") {
						return makeResponse({
							body: {
								startAt: 0,
								total: largeIssues.length,
								issues: largeIssues,
							},
						});
					}
					throw new Error(`Unexpected path: ${parsed.pathname}`);
				}) as typeof fetch,
			});

			const lineRes = await host.callTool("jira_get_transitions", { issueKey: "PROJ-99" });
			const lineText = lineRes.content[0].text!;
			assert.match(lineText, /\[Output truncated:/);
			assert.match(lineText, new RegExp(`showing ${DEFAULT_MAX_LINES} of \\d+ lines`));
			assert.ok(lineText.split("\n").length <= DEFAULT_MAX_LINES + 5);

			const byteRes = await host.callTool("jira_search", { jql: "project = PROJ", maxResults: 50 });
			const byteText = byteRes.content[0].text!;
			assert.match(byteText, /\[Output truncated:/);
			assert.ok(Buffer.byteLength(byteText, "utf8") <= DEFAULT_MAX_BYTES + 512);
		});
	});
});
