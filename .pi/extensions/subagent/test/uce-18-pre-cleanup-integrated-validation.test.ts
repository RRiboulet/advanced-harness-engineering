// UCE-18 pre-cleanup integrated release evidence.
//
// Drives the real installed Pi RPC worker (offline local provider extension) and
// real serialized parent/worker artifacts, then the public parent/worker seams
// for cross-task/run replay, unknown read-only mode ceilings, and migration
// warnings/conversion paths. No real credentials, network calls, external
// mutations, or live provider cache thresholds are used.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ExtensionAPI,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";

import orchestratorExtension from "../../orchestrator/index.ts";
import { CONTEXT_DELTA_MESSAGE_TYPE } from "../../orchestrator/context-delta.ts";
import {
	GATE_OVERRIDE_ENTRY_TYPE,
	GATE_OVERRIDE_TOOL,
	GATE_VERSION,
} from "../../orchestrator/gate.ts";
import {
	POLICY_SKILL_UNLOCK_ENTRY_TYPE,
	POLICY_SKILL_WORKFLOW_ENTRY_TYPE,
	WORKER_AUTHORIZATION_PREFIX,
	WORKER_GRANT_CONSUMED_ENTRY_TYPE,
	WORKER_LAUNCH_ENV,
	buildUnavailableWorkerPolicyRejection,
	createAuthorizationEngine,
	createCapabilityRegistry,
	createExactWorkerGrant,
	getWorkerPolicySyncHandler,
	registerContextDeltaRuntime,
	requestWorkerAuthorization,
	resolveRepoPolicyContext,
	sessionPolicyFile,
	validateExactWorkerGrant,
	type AuthorizationContext,
	type CapabilityRegistry,
	type PermissionRule,
	type WorkerAuthorizationHandler,
	type WorkerLaunchRecord,
} from "../../orchestrator/events.ts";
import { createSubagentExtension } from "../index.ts";
import { defaultSpawnRpc, type SpawnRpcFn, type SpawnRpcOptions } from "../rpc-supervisor.ts";
import { createFakeHost, type FakeHost } from "./fake-pi.ts";
import { waitFor, withEnv } from "./helpers.ts";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../..");
const EVENT_STREAM_URL = import.meta.resolve("@earendil-works/pi-ai/utils/event-stream");
const FIXED_NOW = 1_800_000_000_000;

const BASE_ENV = {
	PI_ALLOW_CAPABILITIES: undefined as string | undefined,
	PI_SUBAGENT_CAPABILITIES: undefined as string | undefined,
	PI_SUBAGENT_CHILD: undefined as string | undefined,
	PI_TMUX_SUBAGENT_CHILD: undefined as string | undefined,
	PI_SUBAGENT_RPC: undefined as string | undefined,
	PI_SUBAGENT_ROLE: undefined as string | undefined,
	PI_ORCHESTRATOR_ROLE: undefined as string | undefined,
	PI_SUBAGENT_WORKER_EXTENSIONS: undefined as string | undefined,
	PI_SUBAGENT_MAX_TURNS: undefined as string | undefined,
	PI_ORCHESTRATOR_DELEGATION: undefined as string | undefined,
	PI_ORCHESTRATOR_DELEGATION_CONFIG: undefined as string | undefined,
	PI_TODO_PATH: undefined as string | undefined,
	PI_SUBAGENT_NOTIFY: "false",
	PI_OFFLINE: "1",
	UCE18_OFFLINE_SCRIPT: undefined as string | undefined,
	UCE18_ARTIFACT_DIR: undefined as string | undefined,
};

interface Workspace {
	root: string;
	cwd: string;
	agentDir: string;
	sessionFile: string;
}

function blocked(value: unknown): value is { block: true; reason?: string } {
	return value !== null && typeof value === "object" && (value as { block?: unknown }).block === true;
}

function sha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

async function fileHash(file: string): Promise<{ sha256: string; bytes: number }> {
	const buffer = await readFile(file);
	return { sha256: sha256(buffer), bytes: buffer.length };
}

async function optionalFileHash(file: string): Promise<{ sha256: string; bytes: number } | null> {
	try {
		return await fileHash(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
		throw error;
	}
}

function usage(input: number, output: number, cacheRead: number, cacheWrite: number, costTotal: number) {
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { total: costTotal },
	};
}

async function withWorkspace<T>(
	prefix: string,
	env: Record<string, string | undefined>,
	fn: (workspace: Workspace) => Promise<T>,
	options: { git?: boolean } = {},
): Promise<T> {
	const root = await mkdtemp(path.join(tmpdir(), prefix));
	const cwd = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	const sessionFile = path.join(agentDir, "parent.jsonl");
	try {
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		if (options.git) execFileSync("git", ["init", "-q", "-b", "main"], { cwd, stdio: "ignore" });
		return await withEnv({ ...BASE_ENV, PI_CODING_AGENT_DIR: agentDir, ...env }, () =>
			fn({ root, cwd, agentDir, sessionFile }),
		);
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
}

async function writeOfflineProvider(root: string): Promise<string> {
	const providerPath = path.join(root, "offline-provider.mjs");
	const source = `import { createAssistantMessageEventStream } from ${JSON.stringify(EVENT_STREAM_URL)};
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
const script = JSON.parse(process.env.UCE18_OFFLINE_SCRIPT || "[]");
const artifactDir = process.env.UCE18_ARTIFACT_DIR;
let count = 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitForFile(file) {
  while (!existsSync(file)) await sleep(25);
}
function messageFor(model, step, index) {
  const content = [];
  if (step.tool) {
    content.push({ type: "toolCall", id: step.id || \`uce18-call-\${index + 1}\`, name: step.tool, arguments: step.args || {} });
  } else {
    content.push({ type: "text", text: step.text || "done" });
  }
  const message = {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    stopReason: step.tool ? "toolUse" : "stop",
    timestamp: Date.now(),
  };
  if (step.usage !== null && step.omitUsage !== true) {
    message.usage = step.usage || {
      input: 100 + index,
      output: 20,
      cacheRead: 40,
      cacheWrite: 10,
      totalTokens: 170 + index,
      cost: { total: 0.25 },
    };
  }
  return message;
}
export default function (pi) {
  pi.registerProvider("offline-uce18", {
    name: "Offline UCE-18 local provider",
    baseUrl: "http://offline.invalid",
    apiKey: "offline",
    api: "uce18-offline",
    models: [{
      id: "offline-model",
      name: "Offline UCE-18 Model",
      reasoning: false,
      input: ["text"],
      cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1.5 },
      contextWindow: 100000,
      maxTokens: 4096,
    }],
    streamSimple(model, context, options) {
      const index = count++;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        try {
          if (artifactDir) {
            mkdirSync(artifactDir, { recursive: true });
            writeFileSync(
              path.join(artifactDir, \`request-\${String(index + 1).padStart(2, "0")}.json\`),
              JSON.stringify({ model: { provider: model.provider, id: model.id }, messages: context.messages }, null, 2),
            );
          }
          const step = script[index] || { text: "done" };
          if (step.waitForFile) await waitForFile(step.waitForFile);
          const message = messageFor(model, step, index);
          await options?.onResponse?.({ status: 200, headers: {} }, model);
          const partial = { ...message, content: [], stopReason: "pending" };
          stream.push({ type: "start", partial });
          const block = message.content[0];
          if (block.type === "text") {
            const started = { ...message, content: [{ type: "text", text: "" }], stopReason: "pending" };
            stream.push({ type: "text_start", contentIndex: 0, partial: started });
            const ended = { ...message, content: [block], stopReason: "pending" };
            stream.push({ type: "text_delta", contentIndex: 0, delta: block.text, partial: ended });
            stream.push({ type: "text_end", contentIndex: 0, content: block.text, partial: ended });
          } else {
            const started = { ...message, content: [{ type: "toolCall", id: block.id, name: block.name, arguments: {} }], stopReason: "pending" };
            stream.push({ type: "toolcall_start", contentIndex: 0, partial: started });
            const ended = { ...message, content: [{ ...block, arguments: block.arguments }], stopReason: "pending" };
            stream.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(block.arguments), partial: ended });
            stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: block, partial: ended });
          }
          stream.push({ type: "done", reason: message.stopReason, message });
          stream.end(message);
        } catch (error) {
          const message = {
            role: "assistant",
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
            stopReason: "error",
            errorMessage: error instanceof Error ? error.message : String(error),
            timestamp: Date.now(),
          };
          stream.push({ type: "error", reason: "error", error: message });
          stream.end(message);
        }
      });
      return stream;
    },
  });
}
`;
	await writeFile(providerPath, source, "utf8");
	return providerPath;
}

function realPiSpawner(transform?: (args: string[], callIndex: number) => string[]): {
	spawnRpc: SpawnRpcFn;
	calls: SpawnRpcOptions[];
} {
	const calls: SpawnRpcOptions[] = [];
	const spawnRpc: SpawnRpcFn = (options) => {
		const callIndex = calls.length;
		const modeIndex = options.args.indexOf("--mode");
		let args = modeIndex >= 0 ? options.args.slice(modeIndex) : [...options.args];
		if (transform) args = transform([...args], callIndex);
		const effective = { ...options, command: process.env.UCE18_PI_BIN ?? "pi", args };
		calls.push(effective);
		return defaultSpawnRpc(effective);
	};
	return { spawnRpc, calls };
}

interface ParentHostOptions {
	cwd: string;
	agentDir: string;
	sessionId: string;
	sessionFile?: string;
	hasUI?: boolean;
	trusted?: boolean;
	branch?: Record<string, unknown>[];
	spawnRpc?: SpawnRpcFn;
	orchestratorDeps?: Record<string, unknown>;
	subagentDeps?: Record<string, unknown>;
	select?: (title: string, options: string[], all: { title: string; options: string[] }[]) => Promise<string | undefined> | string | undefined;
	confirm?: (title: string, message: string) => Promise<boolean> | boolean;
	activeTools?: string[];
}

async function startParentHost(options: ParentHostOptions): Promise<{
	host: FakeHost;
	selects: { title: string; options: string[] }[];
}> {
	const selects: { title: string; options: string[] }[] = [];
	const activeTools = [
		...(options.activeTools ?? [
			"read",
			"bash",
			"edit",
			"write",
			"codemode",
			"subagent",
			"subagent_wait",
			"subagent_status",
			"subagent_cancel",
			"subagent_interrupt",
			"subagent_resume",
			"subagent_clean",
		]),
	];
	const host = createFakeHost({
		sessionId: options.sessionId,
		sessionFile: options.sessionFile ?? path.join(options.agentDir, "parent.jsonl"),
		cwd: options.cwd,
		hasUI: options.hasUI ?? true,
		trusted: options.trusted ?? true,
		branch: options.branch,
		model: { provider: "offline-uce18", id: "offline-model" },
	});
	Object.assign(host.pi, {
		getAllTools: () =>
			activeTools.map((name) => ({
				name,
				description: `UCE-18 ${name} tool`,
				parameters: { type: "object", properties: {} },
			})),
		getActiveTools: () => [...activeTools],
		setActiveTools: (names: string[]) => {
			activeTools.splice(0, activeTools.length, ...names);
		},
		getMcpServers: () => [],
		getFlag: () => undefined,
		getThinkingLevel: () => "medium",
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
	});
	host.ctx.ui.select = async (title: string, opts: string[]) => {
		selects.push({ title, options: [...opts] });
		return options.select ? await options.select(title, opts, selects) : "Deny";
	};
	host.ctx.ui.confirm = async (title: string, message: string) =>
		options.confirm ? await options.confirm(title, message) : true;
	orchestratorExtension(host.pi, { role: "parent", ...(options.orchestratorDeps ?? {}) } as never);
	createSubagentExtension({
		...(options.spawnRpc ? { spawnRpc: options.spawnRpc } : {}),
		...(options.subagentDeps ?? {}),
	} as never)(host.pi);
	await host.fire("session_start", {});
	await host.fire("before_agent_start", { prompt: "UCE-18 integrated validation" });
	return { host, selects };
}

async function fireTool(host: FakeHost, payload: Record<string, unknown>): Promise<unknown> {
	const event = { type: "tool_call", ...payload };
	let result: unknown;
	for (const handler of host.handlers.get("tool_call") ?? []) {
		const value = await handler(event, host.ctx);
		if (value !== undefined) result = value;
		if (blocked(value)) return value;
	}
	return result;
}

async function inputCommand(host: FakeHost, text: string, source = "interactive"): Promise<unknown> {
	return await host.fire("input", { text, source });
}

async function runPermissions(host: FakeHost, args = ""): Promise<string> {
	const before = host.notifications.length;
	const result = await inputCommand(host, args ? `/permissions ${args}` : "/permissions");
	assert.deepEqual(result, { action: "handled" });
	const notifications = host.notifications.slice(before).map((entry) => entry.message);
	return notifications.at(-1) ?? "";
}

async function readJson<T>(file: string): Promise<T> {
	return JSON.parse(await readFile(file, "utf8")) as T;
}

interface RunRecordShape {
	id: string;
	task: string;
	cwd: string;
	role?: string;
	tools?: string[];
	skills?: string[];
	eligibleSkills?: string[];
	executionMode?: string;
	capabilities?: string[];
	maxTurns?: number;
	status: string;
	error?: string;
	runDir: string;
	workerBrief?: Record<string, unknown>;
	usage?: Record<string, unknown>;
	recovery?: {
		taskId?: string;
		operationId?: string;
		attempt?: number;
		classification?: Record<string, unknown>;
		takeover?: Record<string, unknown>;
	};
}

interface PlanRecordShape {
	id: string;
	status: string;
	steps: {
		id: string;
		status: string;
		attempts: number;
		retries: number;
		runIds: string[];
		task: string;
	}[] & Record<string, unknown>[];
}

async function runsIndexPath(agentDir: string, parentSessionId: string): Promise<string> {
	return path.join(agentDir, "subagents", parentSessionId, "runs.json");
}

async function waitForRun(
	agentDir: string,
	parentSessionId: string,
	runId: string,
	timeoutMs = 30_000,
): Promise<RunRecordShape> {
	let found: RunRecordShape | undefined;
	await waitFor(async () => {
		try {
			const runs = await readJson<RunRecordShape[]>(await runsIndexPath(agentDir, parentSessionId));
			found = runs.find((run) => run.id === runId);
			return Boolean(found && found.status !== "queued" && found.status !== "running");
		} catch {
			return false;
		}
	}, timeoutMs);
	assert.ok(found, `run ${runId} never settled`);
	return found;
}

async function waitForPlan(
	agentDir: string,
	parentSessionId: string,
	planId: string,
	timeoutMs = 30_000,
): Promise<PlanRecordShape> {
	let found: PlanRecordShape | undefined;
	await waitFor(async () => {
		try {
			const plans = await readJson<PlanRecordShape[]>(
				path.join(agentDir, "subagents", parentSessionId, "plans.json"),
			);
			found = plans.find((plan) => plan.id === planId);
			return Boolean(found && found.status !== "running");
		} catch {
			return false;
		}
	}, timeoutMs);
	assert.ok(found, `plan ${planId} never settled`);
	return found;
}

async function parseJsonl(file: string): Promise<Record<string, unknown>[]> {
	const content = await readFile(file, "utf8");
	return content
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function workerSessionEntries(runDir: string): Promise<Record<string, unknown>[]> {
	const sessionDir = path.join(runDir, "session");
	const files = (await readdir(sessionDir)).filter((file) => file.endsWith(".jsonl")).sort();
	assert.equal(files.length, 1, `expected one worker session file in ${sessionDir}`);
	return await parseJsonl(path.join(sessionDir, files[0]!));
}

function rejectionRecords(entries: readonly Record<string, unknown>[]): Record<string, unknown>[] {
	return entries
		.filter((entry) => entry.type === "custom" && entry.customType === "orchestrator-authorization-rejection")
		.map((entry) => entry.data as Record<string, unknown>);
}

interface RequestArtifact {
	model: { provider: string; id: string };
	messages: Record<string, unknown>[];
}

async function requestArtifacts(dir: string): Promise<{ name: string; file: string; artifact: RequestArtifact }[]> {
	const files = (await readdir(dir)).filter((file) => /^request-\d+\.json$/.test(file)).sort();
	return await Promise.all(
		files.map(async (name) => {
			const file = path.join(dir, name);
			return { name, file, artifact: await readJson<RequestArtifact>(file) };
		}),
	);
}

function collectStrings(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (Array.isArray(value)) return value.flatMap(collectStrings);
	if (value !== null && typeof value === "object") {
		return Object.values(value as Record<string, unknown>).flatMap(collectStrings);
	}
	return [];
}

function contextDeltaTexts(artifact: RequestArtifact): string[] {
	const output: string[] = [];
	for (const text of collectStrings(artifact.messages)) {
		for (const match of text.matchAll(/<context-delta\b[\s\S]*?<\/context-delta>/gu)) {
			output.push(match[0]);
		}
	}
	return output;
}

function deltaIdsInText(text: string): string[] {
	return [...text.matchAll(/delta-id="([^"]+)"/gu)].map((match) => match[1] ?? "");
}

function assertPrefixStable(artifacts: readonly { name: string; artifact: RequestArtifact }[]): {
	systemHashes: string[];
} {
	assert.ok(artifacts.length > 0, "expected at least one request artifact");
	const systemHashes = artifacts.map(({ artifact }) =>
		sha256(JSON.stringify(artifact.messages[0] ?? null)),
	);
	for (const hash of systemHashes) assert.equal(hash, systemHashes[0], "system/tool prefix bytes changed");
	for (let index = 1; index < artifacts.length; index += 1) {
		const previous = artifacts[index - 1]!.artifact;
		const current = artifacts[index]!.artifact;
		assert.equal(
			JSON.stringify(current.messages.slice(0, previous.messages.length)),
			JSON.stringify(previous.messages),
			`request ${index + 1} rewrote the prior serialized prompt prefix`,
		);
	}
	return { systemHashes };
}

async function recordEvidence(name: string, data: Record<string, unknown>): Promise<void> {
	const dir = process.env.UCE18_EVIDENCE_DIR;
	if (dir) {
		await mkdir(dir, { recursive: true });
		await writeFile(path.join(dir, `${name}.json`), `${JSON.stringify(data, null, 2)}\n`, "utf8");
	}
}

test("UCE-18 real RPC worker enforces direct/nested central decisions under a narrowed grant and records measured artifacts", async () => {
	await withWorkspace("uce18-real-direct-", {}, async ({ root, cwd, agentDir }) => {
		const providerPath = await writeOfflineProvider(root);
		const artifactDir = path.join(root, "worker-requests");
		const script = [
			{ tool: "bash", args: { command: "git push origin main" }, usage: usage(100, 10, 40, 10, 0.25) },
			{
				tool: "codemode",
				args: { code: "return await tools.bash({ command: 'git push origin main' });" },
				usage: usage(110, 12, 44, 11, 0.28),
			},
			{ tool: "bash", args: { command: "terraform apply -auto-approve" }, usage: usage(120, 14, 48, 12, 0.31) },
			{ text: "done", usage: usage(130, 16, 52, 13, 0.34) },
		];
		await withEnv(
			{
				PI_SUBAGENT_WORKER_EXTENSIONS: `${providerPath},builtin:codemode`,
				UCE18_OFFLINE_SCRIPT: JSON.stringify(script),
				UCE18_ARTIFACT_DIR: artifactDir,
			},
			async () => {
				const { host, selects } = await startParentHost({
					cwd,
					agentDir,
					sessionId: "session:uce18-real-direct",
					spawnRpc: realPiSpawner().spawnRpc,
					select: async (title, _options, all) => {
						if (title.startsWith("Approve explicit worker grant")) {
							const count = all.filter((entry) => entry.title.startsWith("Approve explicit worker grant")).length;
							return count === 1 ? "Allow once" : "Deny";
						}
						return "Deny";
					},
					activeTools: ["read", "bash", "edit", "write", "codemode", "subagent", "subagent_wait"],
				});
				const started = await host.callTool("subagent", {
					task: "UCE-18 narrowed real worker operation",
					role: "coder",
					tools: ["bash", "codemode"],
					capabilities: ["git:push"],
					maxTurns: 6,
					handoff: "standalone",
				});
				const run = started.details as unknown as RunRecordShape;
				const finished = await waitForRun(agentDir, "session:uce18-real-direct", run.id);
				assert.equal(finished.status, "completed", finished.error);
				assert.equal(selects.length, 2, "one direct approval, then a fresh nested approval; ceiling denial must not prompt");
				for (const select of selects) assert.match(select.title, /Approve explicit worker grant/);
				assert.match(selects[0]!.title, /git:push/);
				assert.match(selects[0]!.title, new RegExp(run.id));
				assert.match(selects[0]!.title, /coder/);
				assert.match(selects[0]!.title, /implement/);
				assert.match(selects[0]!.title, new RegExp(resolveRepoPolicyContext(cwd).id));

				const expected = {
					input: 100 + 110 + 120 + 130,
					output: 10 + 12 + 14 + 16,
					cacheRead: 40 + 44 + 48 + 52,
					cacheWrite: 10 + 11 + 12 + 13,
					cost: 0.25 + 0.28 + 0.31 + 0.34,
					turns: 4,
				};
				const runUsage = finished.usage as Record<string, unknown>;
				assert.equal(runUsage.input, expected.input);
				assert.equal(runUsage.output, expected.output);
				assert.equal(runUsage.cacheRead, expected.cacheRead);
				assert.equal(runUsage.cacheWrite, expected.cacheWrite);
				assert.equal(runUsage.cost, expected.cost);
				assert.equal(runUsage.turns, expected.turns);
				const promptTokens = expected.input + expected.cacheRead + expected.cacheWrite;
				assert.equal(runUsage.promptTokens, promptTokens);
				assert.equal(runUsage.cacheHitRate, expected.cacheRead / promptTokens);
				assert.equal(runUsage.incomplete, false);
				assert.deepEqual(runUsage.warnings, []);

				const artifacts = await requestArtifacts(artifactDir);
				assert.equal(artifacts.length, 4, "one serialized model-input artifact per scripted turn");
				const { systemHashes } = assertPrefixStable(artifacts);
				assert.deepEqual(
					artifacts.map(({ artifact }) => artifact.messages.map((message) => message.role)),
					[
						["system", "user"],
						["system", "user", "assistant", "toolResult"],
						["system", "user", "assistant", "toolResult", "assistant", "toolResult"],
						["system", "user", "assistant", "toolResult", "assistant", "toolResult", "assistant", "toolResult"],
					],
				);

				const sessionEntries = await workerSessionEntries(finished.runDir);
				const rejections = rejectionRecords(sessionEntries);
				const visible = rejections.filter((record) => record.action === "visible");
				const approvalDenied = visible.find((record) => record.code === "approval-denied");
				const ceilingDenied = visible.find((record) => record.code === "worker-capability-denied");
				assert.ok(approvalDenied, JSON.stringify(visible));
				assert.equal(approvalDenied.source, "permission");
				assert.equal(approvalDenied.actor, "worker");
				assert.equal(approvalDenied.equivalenceKey, "shell:git:push:v1");
				assert.equal(typeof approvalDenied.policyVersion, "number");
				assert.ok(ceilingDenied, JSON.stringify(visible));
				assert.equal(ceilingDenied.source, "worker");
				assert.match(String(ceilingDenied.remedy), /capability|ceiling|grant/i);
				assert.equal(String(approvalDenied.remedy).length > 0, true);

				const brief = await readJson<Record<string, unknown>>(path.join(finished.runDir, "brief.json"));
				assert.deepEqual((brief.authorizationCeiling as Record<string, unknown>).capabilities, []);
				assert.deepEqual((brief.authorizationCeiling as Record<string, unknown>).capabilityCeiling, ["git:push"]);
				const task = await readFile(path.join(finished.runDir, "task.md"), "utf8");
				assert.match(task, /UCE-18 narrowed real worker operation/);
				assert.equal(artifacts.some(({ artifact }) => contextDeltaTexts(artifact).length > 0), false);

				const hashes = {
					brief: await fileHash(path.join(finished.runDir, "brief.json")),
					task: await fileHash(path.join(finished.runDir, "task.md")),
					stream: await fileHash(path.join(finished.runDir, "stream.jsonl")),
					session: await fileHash(
						path.join(
							finished.runDir,
							"session",
							(await readdir(path.join(finished.runDir, "session"))).find((file) => file.endsWith(".jsonl"))!,
						),
					),
					requests: Object.fromEntries(
						await Promise.all(
							artifacts.map(async ({ name, file }) => [name, await fileHash(file)]),
						),
					),
					systemPromptSha256: systemHashes[0],
				};
				await recordEvidence("real-rpc-direct", {
					workerId: run.id,
					runId: run.id,
					taskId: finished.recovery?.taskId ?? run.id,
					parentSessionId: "session:uce18-real-direct",
					repoId: resolveRepoPolicyContext(cwd).id,
					promptOptions: selects.map((entry) => entry.options),
					promptCount: selects.length,
					usage: runUsage,
					rejections: visible.map((record) => ({
						code: record.code,
						source: record.source,
						policyVersion: record.policyVersion,
						equivalenceKey: record.equivalenceKey,
					})),
					hashes,
					artifacts: artifacts.map(({ name }) => name),
				});
				await host.fire("session_shutdown", {});
			},
		);
	});
});

test("UCE-18 real RPC worker applies a live repo policy update while busy, emits one permission delta, and preserves prefixes", async () => {
	await withWorkspace("uce18-real-live-", { git: true }, async ({ root, cwd, agentDir }) => {
		const providerPath = await writeOfflineProvider(root);
		const artifactDir = path.join(root, "worker-requests");
		const startedFile = path.join(cwd, "started.txt");
		const flagFile = path.join(cwd, "flag.txt");
		const script = [
			{
				tool: "bash",
				args: { command: "touch started.txt; while [ ! -f flag.txt ]; do sleep 0.05; done; echo ready" },
				usage: usage(200, 20, 80, 20, 0.5),
			},
			{
				tool: "codemode",
				args: { code: "return await tools.bash({ command: 'git push origin main' });" },
				usage: usage(220, 24, 88, 22, 0.56),
			},
			{ text: "done", usage: usage(240, 28, 96, 24, 0.62) },
		];
		await withEnv(
			{
				PI_SUBAGENT_WORKER_EXTENSIONS: `${providerPath},builtin:codemode`,
				UCE18_OFFLINE_SCRIPT: JSON.stringify(script),
				UCE18_ARTIFACT_DIR: artifactDir,
			},
			async () => {
				const { host, selects } = await startParentHost({
					cwd,
					agentDir,
					sessionId: "session:uce18-real-live",
					spawnRpc: realPiSpawner().spawnRpc,
					select: async () => "Deny",
					activeTools: ["read", "bash", "edit", "write", "codemode", "subagent", "subagent_wait"],
				});
				const started = await host.callTool("subagent", {
					task: "UCE-18 live policy update operation",
					role: "coder",
					tools: ["bash", "codemode"],
					capabilities: ["git:push"],
					maxTurns: 5,
					handoff: "standalone",
				});
				const run = started.details as unknown as RunRecordShape;
				await waitFor(async () => {
					try {
						await access(startedFile);
						return true;
					} catch {
						return false;
					}
				}, 15_000);
				const restrictOutput = await runPermissions(
					host,
					"restrict repo rule:uce18-live-deny capability git:push",
				);
				assert.match(restrictOutput, /Added exact repo deny/);
				const parentDeltaAudit = host.appended.find(
					(entry) =>
						entry.customType === "orchestrator-context-delta" &&
						(entry.data as { action?: string; delta?: { kind?: string; payload?: { ruleId?: string } } })
							.action === "emitted" &&
						(entry.data as { delta?: { kind?: string; payload?: { ruleId?: string } } }).delta?.kind === "permission" &&
						(entry.data as { delta?: { payload?: { ruleId?: string } } }).delta?.payload?.ruleId ===
							"rule:uce18-live-deny",
				);
				assert.ok(parentDeltaAudit, "parent permission restriction emits a context delta audit record");
				await writeFile(flagFile, "release\n", "utf8");
				const finished = await waitForRun(agentDir, "session:uce18-real-live", run.id);
				assert.equal(finished.status, "completed", finished.error);
				assert.equal(selects.length, 0, "the live repo deny is evaluated before any worker approval prompt");

				const repoId = resolveRepoPolicyContext(cwd).id;
				const sessionEntries = await workerSessionEntries(finished.runDir);
				const rejections = rejectionRecords(sessionEntries);
				const denied = rejections.find(
					(record) => record.action === "visible" && record.code === "permission-denied",
				);
				assert.ok(denied, JSON.stringify(rejections));
				assert.equal(denied.source, "permission");
				assert.equal(denied.decidedBy, "repo");
				assert.ok(Array.isArray(denied.matchedRuleIds));
				assert.ok((denied.matchedRuleIds as string[]).includes("rule:uce18-live-deny"));
				assert.equal(denied.repoId, repoId);
				assert.equal(typeof denied.policyVersion, "number");
				assert.ok((denied.policyVersion as number) >= 2, "worker denied under the next live policy version");

				const artifacts = await requestArtifacts(artifactDir);
				assert.equal(artifacts.length, 3);
				const { systemHashes } = assertPrefixStable(artifacts);
				assert.deepEqual(
					artifacts.map(({ artifact }) => contextDeltaTexts(artifact).length),
					[0, 0, 1],
					"one changed-state permission delta appears after the live policy update",
				);
				const deltaText = contextDeltaTexts(artifacts[2]!.artifact)[0]!;
				assert.match(deltaText, /kind="permission"/);
				assert.match(deltaText, /rule:uce18-live-deny/);
				assert.match(deltaText, /delta-id="permission:worker-policy:/);
				const deltaIds = deltaIdsInText(deltaText);
				assert.equal(new Set(deltaIds).size, deltaIds.length, "the delta id is not duplicated in the request");
				const payloadMatch = /<context-delta[^>]*>\n([\s\S]*?)\n<\/context-delta>/u.exec(deltaText);
				assert.ok(payloadMatch, deltaText);
				const payload = JSON.parse(payloadMatch[1]!) as {
					state: string;
					policyVersion: number;
					restrictions: { ruleId: string }[];
				};
				assert.equal(payload.state, "denied");
				assert.ok(payload.policyVersion >= 2);
				assert.deepEqual(payload.restrictions.map((rule) => rule.ruleId), ["rule:uce18-live-deny"]);

				const deltaAudits = sessionEntries.filter(
					(entry) =>
						entry.type === "custom" &&
						entry.customType === "orchestrator-context-delta" &&
						(entry.data as { action?: string }).action === "emitted" &&
						(entry.data as { delta?: { kind?: string; deltaId?: string } }).delta?.kind === "permission" &&
						String((entry.data as { delta?: { deltaId?: string } }).delta?.deltaId ?? "").startsWith(
							"permission:worker-policy:",
						),
				);
				assert.equal(deltaAudits.length, 1, "repeated syncs of the same restriction do not duplicate the delta");
				const deltaMessages = sessionEntries.filter(
					(entry) => entry.type === "custom_message" && entry.customType === CONTEXT_DELTA_MESSAGE_TYPE,
				);
				assert.equal(deltaMessages.length, 1);

				const expected = {
					input: 200 + 220 + 240,
					output: 20 + 24 + 28,
					cacheRead: 80 + 88 + 96,
					cacheWrite: 20 + 22 + 24,
					cost: 0.5 + 0.56 + 0.62,
					turns: 3,
				};
				const runUsage = finished.usage as Record<string, unknown>;
				assert.equal(runUsage.input, expected.input);
				assert.equal(runUsage.output, expected.output);
				assert.equal(runUsage.cacheRead, expected.cacheRead);
				assert.equal(runUsage.cacheWrite, expected.cacheWrite);
				assert.equal(runUsage.cost, expected.cost);
				assert.equal(runUsage.turns, expected.turns);
				assert.equal(runUsage.incomplete, false);

				const hashes = {
					brief: await fileHash(path.join(finished.runDir, "brief.json")),
					task: await fileHash(path.join(finished.runDir, "task.md")),
					stream: await fileHash(path.join(finished.runDir, "stream.jsonl")),
					requests: Object.fromEntries(
						await Promise.all(
							artifacts.map(async ({ name, file }) => [name, await fileHash(file)]),
						),
					),
					systemPromptSha256: systemHashes[0],
				};
				await recordEvidence("real-rpc-live-policy", {
					workerId: run.id,
					runId: run.id,
					taskId: finished.recovery?.taskId ?? run.id,
					parentSessionId: "session:uce18-real-live",
					repoId,
					promptCount: selects.length,
					rejection: {
						code: denied.code,
						source: denied.source,
						decidedBy: denied.decidedBy,
						policyVersion: denied.policyVersion,
						matchedRuleIds: denied.matchedRuleIds,
					},
					deltaId: deltaIds[0],
					parentDeltaAudit: parentDeltaAudit.data,
					workerDeltaAuditCount: deltaAudits.length,
					workerDeltaMessageCount: deltaMessages.length,
					usage: runUsage,
					hashes,
				});
				await host.fire("session_shutdown", {});
			},
		);
	});
});

test("UCE-18 real RPC worker bounded recovery uses real Pi startup failures and honors takeover denial/approval", async () => {
	for (const scenario of [
		{ key: "deny", answer: "Deny", expectTakeover: false },
		{ key: "allow", answer: "Allow parent takeover", expectTakeover: true },
	] as const) {
		await withWorkspace(`uce18-recovery-${scenario.key}-`, {}, async ({ root, cwd, agentDir }) => {
			const spawner = realPiSpawner((args) => {
				const replace = (flag: string, value: string): void => {
					const index = args.indexOf(flag);
					if (index >= 0) args[index + 1] = value;
				};
				replace("--provider", "missing-uce18-provider");
				replace("--model", "missing-uce18-model");
				return args;
			});
			const takeoverCalls: Record<string, unknown>[] = [];
			const selects: { title: string; options: string[] }[] = [];
			const { host } = await startParentHost({
				cwd,
				agentDir,
				sessionId: `session:uce18-recovery-${scenario.key}`,
				spawnRpc: spawner.spawnRpc,
				subagentDeps: {
					parentTakeover: (request: Record<string, unknown>) => {
						takeoverCalls.push(request);
						return { executed: true, output: "parent takeover executed the original scope" };
					},
				},
				select: async (title, options, all) => {
					selects.push({ title, options: [...options] });
					return title.includes("worker recovery exhausted") ? scenario.answer : "Deny";
				},
				activeTools: ["read", "bash", "edit", "write", "subagent", "subagent_wait", "subagent_status"],
			});
			const started = await host.callTool("subagent", {
				tasks: [
					{
						id: "flaky",
						task: "UCE-18 bounded recovery operation",
						role: "coder",
						tools: ["bash"],
						capabilities: ["git:push"],
						retries: 1,
						maxTurns: 3,
					},
				],
			});
			const plan = (started.details as { plan: PlanRecordShape }).plan;
			assert.equal(plan.steps[0]?.retries, 1, "recovery must use an explicitly configured non-default retry bound");
			const finishedPlan = await waitForPlan(
				agentDir,
				`session:uce18-recovery-${scenario.key}`,
				plan.id,
			);
			assert.equal(finishedPlan.status, "failed");
			assert.equal(finishedPlan.steps[0]?.attempts, 2);
			await waitFor(() => selects.length >= 1 && takeoverCalls.length === (scenario.expectTakeover ? 1 : 0), 5_000);
			const runsIndex = await runsIndexPath(agentDir, `session:uce18-recovery-${scenario.key}`);
			await waitFor(async () => {
				const latest = await readJson<RunRecordShape[]>(runsIndex);
				const runs = latest.filter((run) => run.task === "UCE-18 bounded recovery operation");
				const finalState = runs.at(-1)?.recovery?.takeover?.status;
				return finalState === (scenario.expectTakeover ? "executed" : "denied");
			}, 5_000);
			const runs = await readJson<RunRecordShape[]>(runsIndex);
			const stepRuns = runs.filter((run) => run.task === "UCE-18 bounded recovery operation");
			assert.equal(stepRuns.length, 2, "one initial attempt plus the configured retry");
			assert.equal(spawner.calls.length, 2, "each attempt spawned a real Pi process");
			assert.ok(
				spawner.calls.every((call) => {
					const provider = call.args[call.args.indexOf("--provider") + 1];
					const model = call.args[call.args.indexOf("--model") + 1];
					return provider === "missing-uce18-provider" && model === "missing-uce18-model";
				}),
			);
			const scope = stepRuns.map((run) => ({
				task: run.task,
				cwd: run.cwd,
				role: run.role,
				tools: run.tools,
				capabilities: run.capabilities,
				maxTurns: run.maxTurns,
				executionMode: run.executionMode,
			}));
			assert.deepEqual(scope[1], scope[0], "retries preserve the exact original operation scope");
			for (const run of stepRuns) {
				assert.equal(run.status, "failed");
				assert.match(run.error ?? "", /exited before settling|Unknown provider/i);
				assert.equal(run.recovery?.classification?.kind, "launch-unavailable");
				assert.equal(run.recovery?.classification?.retryable, true);
			}
			assert.equal(selects.length, 1, "exhausted recovery prompts once for takeover consent");
			assert.match(selects[0]!.title, /worker recovery exhausted/i);
			assert.match(selects[0]!.title, /2\/2/);
			assert.match(selects[0]!.title, /UCE-18 bounded recovery operation|Repository:/i);
			assert.deepEqual(selects[0]!.options, ["Allow parent takeover", "Deny"]);
			const finalRun = stepRuns[1]!;
			if (scenario.expectTakeover) {
				assert.equal(takeoverCalls.length, 1);
				const request = takeoverCalls[0]!;
				assert.equal(request.task, "UCE-18 bounded recovery operation");
				assert.equal(request.cwd, cwd);
				assert.equal(request.role, "coder");
				assert.equal(request.mode, "implement");
				assert.deepEqual(request.tools, ["bash"]);
				assert.deepEqual(request.capabilities, ["git:push"]);
				assert.equal(request.taskId, "flaky");
				assert.equal(request.runId, finalRun.id);
				assert.equal(finalRun.recovery?.takeover?.status, "executed");
			} else {
				assert.equal(takeoverCalls.length, 0, "denied takeover causes no parent execution");
				assert.equal(finalRun.recovery?.takeover?.status, "denied");
			}
			await recordEvidence(`real-rpc-recovery-${scenario.key}`, {
				planId: plan.id,
				runIds: stepRuns.map((run) => run.id),
				taskId: stepRuns[0]!.recovery?.taskId ?? "flaky",
				parentSessionId: `session:uce18-recovery-${scenario.key}`,
				repoId: resolveRepoPolicyContext(cwd).id,
				spawnedProcesses: spawner.calls.length,
				takeoverPromptCount: selects.length,
				takeoverCalls: takeoverCalls.length,
				finalTakeoverStatus: finalRun.recovery?.takeover?.status,
				finalError: finalRun.error,
				hashes: {
					plan: await fileHash(path.join(agentDir, "subagents", `session:uce18-recovery-${scenario.key}`, "plans.json")),
					runs: await fileHash(await runsIndexPath(agentDir, `session:uce18-recovery-${scenario.key}`)),
					stream: await optionalFileHash(path.join(finalRun.runDir, "stream.jsonl")),
				},
			});
			await host.fire("session_shutdown", {});
		});
	}
});

test("UCE-18 real RPC worker pauses on a disconnected policy channel and recovers after reconnect", async () => {
	await withWorkspace("uce18-real-disconnect-", { git: true }, async ({ root, cwd, agentDir }) => {
		const providerPath = await writeOfflineProvider(root);
		const artifactDir = path.join(root, "worker-requests");
		const release2 = path.join(root, "release-step-2");
		const release3 = path.join(root, "release-step-3");
		const script = [
			{ tool: "bash", args: { command: "touch first.txt" }, usage: usage(50, 5, 20, 5, 0.1) },
			{
				tool: "bash",
				args: { command: "touch disconnected.txt" },
				waitForFile: release2,
				usage: usage(55, 6, 22, 6, 0.12),
			},
			{
				tool: "bash",
				args: { command: "touch reconnected.txt" },
				waitForFile: release3,
				usage: usage(60, 7, 24, 7, 0.14),
			},
			{ text: "done", usage: usage(65, 8, 26, 8, 0.16) },
		];
		await withEnv(
			{
				PI_SUBAGENT_WORKER_EXTENSIONS: providerPath,
				UCE18_OFFLINE_SCRIPT: JSON.stringify(script),
				UCE18_ARTIFACT_DIR: artifactDir,
			},
			async () => {
				let connected = true;
				const syncWorkerPolicy = async (
					info: Parameters<NonNullable<ReturnType<typeof getWorkerPolicySyncHandler>>>[0],
					ctx?: Parameters<NonNullable<ReturnType<typeof getWorkerPolicySyncHandler>>>[1],
				) => {
					if (!connected) return { ok: false as const, rejection: buildUnavailableWorkerPolicyRejection() };
					const handler = getWorkerPolicySyncHandler();
					if (!handler) return { ok: false as const, rejection: buildUnavailableWorkerPolicyRejection() };
					return await handler(info, ctx);
				};
				const { host, selects } = await startParentHost({
					cwd,
					agentDir,
					sessionId: "session:uce18-real-disconnect",
					spawnRpc: realPiSpawner().spawnRpc,
					subagentDeps: { syncWorkerPolicy },
					select: async () => "Deny",
					activeTools: ["read", "bash", "edit", "write", "subagent", "subagent_wait"],
				});
				const started = await host.callTool("subagent", {
					task: "UCE-18 policy disconnect probe",
					role: "coder",
					tools: ["bash"],
					capabilities: ["git:push"],
					maxTurns: 6,
					handoff: "standalone",
				});
				const run = started.details as unknown as RunRecordShape;
				await waitFor(async () => {
					try {
						await access(path.join(artifactDir, "request-02.json"));
						return true;
					} catch {
						return false;
					}
				}, 15_000);
				connected = false;
				await writeFile(release2, "go\n", "utf8");
				await waitFor(async () => {
					try {
						await access(path.join(artifactDir, "request-03.json"));
						return true;
					} catch {
						return false;
					}
				}, 15_000);
				connected = true;
				await writeFile(release3, "go\n", "utf8");
				const finished = await waitForRun(agentDir, "session:uce18-real-disconnect", run.id);
				assert.equal(finished.status, "completed", finished.error);
				assert.equal(selects.length, 0);

				for (const present of ["first.txt", "reconnected.txt"]) {
					await access(path.join(cwd, present));
				}
				await assert.rejects(() => access(path.join(cwd, "disconnected.txt")));
				const sessionEntries = await workerSessionEntries(finished.runDir);
				const rejections = rejectionRecords(sessionEntries);
				const paused = rejections.find(
					(record) => record.action === "visible" && record.code === "worker-policy-unavailable",
				);
				assert.ok(paused, JSON.stringify(rejections));
				assert.equal(paused.source, "worker");
				assert.match(String(paused.remedy), /reconnect|apply a valid policy update/i);

				const artifacts = await requestArtifacts(artifactDir);
				assert.equal(artifacts.length, 4);
				assertPrefixStable(artifacts);
				const expectedInput = 50 + 55 + 60 + 65;
				const expectedCacheRead = 20 + 22 + 24 + 26;
				const expectedCacheWrite = 5 + 6 + 7 + 8;
				const runUsage = finished.usage as Record<string, unknown>;
				assert.equal(runUsage.input, expectedInput);
				assert.equal(runUsage.output, 5 + 6 + 7 + 8);
				assert.equal(runUsage.cacheRead, expectedCacheRead);
				assert.equal(runUsage.cacheWrite, expectedCacheWrite);
				assert.equal(runUsage.cost, 0.1 + 0.12 + 0.14 + 0.16);
				assert.equal(runUsage.turns, 4);
				assert.equal(runUsage.cacheHitRate, expectedCacheRead / (expectedInput + expectedCacheRead + expectedCacheWrite));
				assert.equal(runUsage.incomplete, false);

				await recordEvidence("real-rpc-disconnect", {
					workerId: run.id,
					runId: run.id,
					taskId: finished.recovery?.taskId ?? run.id,
					parentSessionId: "session:uce18-real-disconnect",
					repoId: resolveRepoPolicyContext(cwd).id,
					rejection: {
						code: paused.code,
						source: paused.source,
						remedy: paused.remedy,
					},
					hashes: {
						brief: await fileHash(path.join(finished.runDir, "brief.json")),
						task: await fileHash(path.join(finished.runDir, "task.md")),
						stream: await fileHash(path.join(finished.runDir, "stream.jsonl")),
						requests: Object.fromEntries(
							await Promise.all(
								artifacts.map(async ({ name, file }) => [name, await fileHash(file)]),
							),
						),
					},
					usage: runUsage,
				});
				await host.fire("session_shutdown", {});
			},
		);
	});
});

function ceilingFixtureRegistry(): CapabilityRegistry {
	const registry = createCapabilityRegistry();
	registry.registerRepo({ id: "repo:uce18-ceiling", activation: "Select repo:uce18-ceiling in /permissions." });
	registry.registerIntegration({
		id: "mcp:fixture",
		defaultClass: "unknown",
		tools: ["mcp__fixture__mutate"],
		activation: "Enable and approve the fixture MCP integration.",
	});
	registry.registerTool({
		id: "mcp__fixture__mutate",
		integrationId: "mcp:fixture",
		defaultClass: "unknown",
		activation: "Approve the exact fixture external mutation.",
	});
	registry.registerClassification({
		operation: "tool:mcp__fixture__mutate",
		class: "unknown",
		capabilities: [],
		source: "uce18-fixture-unknown",
		toolId: "mcp__fixture__mutate",
		integrationId: "mcp:fixture",
		readOnlyDeclarationTrusted: false,
		equivalenceKey: "tool:mcp__fixture__mutate:v1",
	});
	registry.registerIntegration({
		id: "fixture-read",
		defaultClass: "unknown",
		tools: ["fixture_read"],
		activation: "Enable and user-trust the fixture read integration.",
	});
	registry.registerTool({
		id: "fixture_read",
		integrationId: "fixture-read",
		defaultClass: "ordinary",
		activation: "Use the user-trusted fixture read operation.",
	});
	registry.registerClassification({
		operation: "tool:fixture_read",
		class: "ordinary",
		capabilities: [],
		source: "uce18-fixture-read",
		toolId: "fixture_read",
		integrationId: "fixture-read",
		readOnlyDeclarationTrusted: true,
		equivalenceKey: "tool:fixture_read:v1",
	});
	return registry;
}

function ceilingContext(
	registry: CapabilityRegistry,
	overrides: Partial<AuthorizationContext>,
): AuthorizationContext {
	return {
		sessionId: "session:uce18-ceiling",
		executionId: "execution:uce18-ceiling",
		runId: "run:uce18-ceiling",
		taskId: "task:uce18-ceiling",
		repoId: "repo:uce18-ceiling",
		actor: "parent",
		role: "coder",
		mode: "implement",
		modeSource: "explicit",
		toolId: "mcp__fixture__mutate",
		integrationId: "mcp:fixture",
		policyVersion: 1,
		catalogVersion: registry.catalogVersion,
		...overrides,
	};
}

async function createWorkerHostForCeiling(
	cwd: string,
	launch: WorkerLaunchRecord,
	registry: CapabilityRegistry,
): Promise<{ host: FakeHost; prompts: string[]; protectedRequests: string[] }> {
	const prompts: string[] = [];
	const protectedRequests: string[] = [];
	const host = createFakeHost({
		sessionId: launch.runId,
		sessionFile: path.join(cwd, `worker-${launch.runId}.jsonl`),
		cwd,
		hasUI: true,
		trusted: true,
		mode: "rpc",
	});
	host.ctx.ui.select = async (title: string) => {
		if (title.startsWith(WORKER_AUTHORIZATION_PREFIX)) {
			protectedRequests.push(title);
			return "Deny";
		}
		if (/^Revalidate worker ceiling for /i.test(title)) {
			protectedRequests.push(title);
			return "Deny";
		}
		prompts.push(title);
		return "Deny";
	};
	await withEnv(
		{
			PI_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_RPC: "1",
			PI_SUBAGENT_ROLE: launch.role,
			PI_ORCHESTRATOR_ROLE: "worker",
			[WORKER_LAUNCH_ENV]: JSON.stringify(launch),
		},
		async () => {
			Object.assign(host.pi, {
				getFlag: () => undefined,
				getActiveTools: () => [...launch.tools],
				getThinkingLevel: () => "medium",
				registerMessageRenderer: () => undefined,
				registerEntryRenderer: () => undefined,
			});
			createSubagentExtension({ capabilityRegistry: registry } as never)(host.pi);
			await host.fire("session_start", {});
		},
	);
	return { host, prompts, protectedRequests };
}

test("UCE-18 explicit review/plan deny unknown external calls with approval present and keep trusted read-only under normal trust/repo policy", async () => {
	for (const mode of ["review", "plan"] as const) {
		await withWorkspace(
			`uce18-ceiling-${mode}-`,
			{},
			async ({ cwd, agentDir, sessionFile }) => {
				const registry = ceilingFixtureRegistry();
				let approveCalls = 0;
				let sideEffects = 0;
				const engineResult = await createAuthorizationEngine(registry).dispatch({
					context: ceilingContext(registry, {
						mode,
						modeSource: "explicit",
						toolId: "mcp__fixture__mutate",
						integrationId: "mcp:fixture",
					}),
					operation: "tool:mcp__fixture__mutate",
					input: { payload: "fixture" },
					approve: (decision) => {
						approveCalls += 1;
						return {
							allowed: true,
							ruleId: "approval:uce18-mode",
							scopeKey: decision.approvalScopeKey,
						};
					},
					execute: () => {
						sideEffects += 1;
					},
				});
				assert.equal(engineResult.executed, false);
				assert.equal(engineResult.decision.rejection?.code, "mode-denied");
				assert.equal(engineResult.decision.rejection?.source, "mode");
				assert.equal(engineResult.decision.rejection?.decidedBy, "default");
				assert.equal(engineResult.decision.rejection?.retryable, false);
				assert.match(engineResult.decision.rejection?.remedy ?? "", new RegExp(mode, "i"));
				assert.equal(approveCalls, 0, "mode ceiling denies before the approval callback");
				assert.equal(sideEffects, 0);

				let parentSelects = 0;
				const { host } = await startParentHost({
					cwd,
					agentDir,
					sessionId: `session:uce18-ceiling-${mode}`,
					sessionFile,
					orchestratorDeps: {
						capabilityRegistry: registry,
						policyMode: mode,
						policyModeSource: "explicit",
					},
					select: async () => {
						parentSelects += 1;
						return "Allow once";
					},
					activeTools: ["read", "bash", "write", "mcp__fixture__mutate", "fixture_read", "subagent"],
				});
				const spyParent = (value: unknown): boolean => {
					if (!blocked(value)) sideEffects += 1;
					return blocked(value);
				};
				const unknownDirect = await fireTool(host, {
					toolName: "mcp__fixture__mutate",
					toolCallId: `call:${mode}:unknown-direct`,
					input: { payload: "fixture" },
				});
				assert.ok(spyParent(unknownDirect));
				assert.match((unknownDirect as { reason?: string }).reason ?? "", /mode-denied/);
				const unknownNested = await fireTool(host, {
					toolName: "mcp__fixture__mutate",
					toolCallId: `call:${mode}:unknown-nested`,
					parentToolCallId: "call:codemode",
					input: { payload: "fixture" },
				});
				assert.ok(spyParent(unknownNested));
				assert.match((unknownNested as { reason?: string }).reason ?? "", /mode-denied/);
				const untrustedReadOnly = await fireTool(host, {
					toolName: "fixture_read",
					toolCallId: `call:${mode}:untrusted-read`,
					input: {},
				});
				assert.ok(spyParent(untrustedReadOnly), "untrusted read-only declaration stays unknown under mode ceiling");
				assert.match((untrustedReadOnly as { reason?: string }).reason ?? "", /mode-denied/);
				assert.equal(parentSelects, 0, "no unknown/external call prompted before the mode denial");
				assert.equal(sideEffects, 0);
				const visible = host.appended
					.filter((entry) => entry.customType === "orchestrator-authorization-rejection")
					.map((entry) => entry.data as Record<string, unknown>)
					.filter((record) => record.action === "visible");
				assert.ok(visible.length >= 1);
				const modeRejection = visible.at(-1)!;
				assert.equal(modeRejection.source, "mode");
				assert.equal(modeRejection.code, "mode-denied");

				await writeFile(
					path.join(agentDir, "permissions.json"),
					JSON.stringify({ version: 1, trustedIntegrations: ["fixture-read"], rules: [] }),
					"utf8",
				);
				const trustedRead = await fireTool(host, {
					toolName: "fixture_read",
					toolCallId: `call:${mode}:trusted-read`,
					input: {},
				});
				assert.equal(trustedRead, undefined, "user-trusted typed read-only remains allowed under review/plan");
				assert.equal(parentSelects, 0);

				const repoId = resolveRepoPolicyContext(cwd).id;
				await mkdir(path.join(cwd, ".pi"), { recursive: true });
				await writeFile(
					path.join(cwd, ".pi", "permissions.json"),
					JSON.stringify({
						version: 1,
						rules: [
							{
								id: "rule:uce18-deny-read",
								effect: "deny",
								duration: "persistent",
								toolId: "fixture_read",
								repoId,
								createdBy: "user",
							},
						],
					}),
					"utf8",
				);
				const deniedRead = await fireTool(host, {
					toolName: "fixture_read",
					toolCallId: `call:${mode}:denied-read`,
					input: {},
				});
				assert.ok(spyParent(deniedRead));
				assert.match((deniedRead as { reason?: string }).reason ?? "", /permission-denied/);
				assert.doesNotMatch((deniedRead as { reason?: string }).reason ?? "", /mode-denied/);
				const deniedRecord = host.appended
					.filter((entry) => entry.customType === "orchestrator-authorization-rejection")
					.map((entry) => entry.data as Record<string, unknown>)
					.filter((record) => record.action === "visible")
					.at(-1)!;
				assert.equal(deniedRecord.source, "permission");
				assert.ok((deniedRecord.matchedRuleIds as string[]).includes("rule:uce18-deny-read"));
				assert.equal(parentSelects, 0);

				const workerLaunch: WorkerLaunchRecord = {
					parentSessionId: `session:uce18-ceiling-${mode}`,
					workerId: "worker:uce18-ceiling",
					runId: "run:uce18-ceiling",
					taskId: "task:uce18-ceiling",
					repoId,
					repoPolicyFile: path.join(cwd, ".pi", "permissions.json"),
					role: "coder",
					mode,
					modeSource: "explicit",
					tools: ["bash", "mcp__fixture__mutate", "fixture_read"],
					integrations: ["local", "mcp:fixture", "fixture-read"],
					capabilityCeiling: [],
					policyVersion: 1,
				};
				const worker = await createWorkerHostForCeiling(cwd, workerLaunch, registry);
				const workerUnknown = await fireTool(worker.host, {
					toolName: "mcp__fixture__mutate",
					toolCallId: `call:${mode}:worker-unknown`,
					parentToolCallId: "call:worker-codemode",
					input: { payload: "fixture" },
				});
				assert.ok(blocked(workerUnknown));
				assert.match((workerUnknown as { reason?: string }).reason ?? "", /mode-denied/);
				const workerDeniedRead = await fireTool(worker.host, {
					toolName: "fixture_read",
					toolCallId: `call:${mode}:worker-denied-read`,
					input: {},
				});
				assert.ok(blocked(workerDeniedRead));
				assert.match((workerDeniedRead as { reason?: string }).reason ?? "", /permission-denied/);
				assert.doesNotMatch((workerDeniedRead as { reason?: string }).reason ?? "", /mode-denied/);
				assert.equal(
					worker.prompts.length,
					0,
					`worker mode/repo denies resolve before any generic approval prompt: ${JSON.stringify(worker.prompts)}`,
				);
				assert.ok(
					worker.protectedRequests.every(
						(title) => title === "Deny" ? false : title.startsWith(WORKER_AUTHORIZATION_PREFIX) || /^Revalidate worker ceiling/i.test(title),
					),
					JSON.stringify(worker.protectedRequests),
				);
				await rm(path.join(cwd, ".pi", "permissions.json"));
				const workerTrustedRead = await fireTool(worker.host, {
					toolName: "fixture_read",
					toolCallId: `call:${mode}:worker-trusted-read`,
					input: {},
				});
				assert.equal(workerTrustedRead, undefined);
				assert.equal(worker.prompts.length, 0);

				await recordEvidence(`unknown-readonly-${mode}`, {
					mode,
					modeSource: "explicit",
					engine: {
						executed: engineResult.executed,
						approveCalls,
						sideEffects,
						code: engineResult.decision.rejection?.code,
						source: engineResult.decision.rejection?.source,
						matchedRuleIds: engineResult.decision.matchedRuleIds,
					},
					parent: {
						selects: parentSelects,
						unknownDirectCode: "mode-denied",
						unknownNestedCode: "mode-denied",
						untrustedReadCode: "mode-denied",
						trustedReadAllowed: trustedRead === undefined,
						repoDeniedReadSource: deniedRecord.source,
						repoDeniedMatchedRuleIds: deniedRecord.matchedRuleIds,
						sideEffects,
					},
					worker: {
						runId: workerLaunch.runId,
						taskId: workerLaunch.taskId,
						promptTitles: worker.prompts,
						protectedChannelRequests: worker.protectedRequests.length,
						unknownCode: "mode-denied",
						repoDeniedSource: "permission",
						trustedReadAllowed: workerTrustedRead === undefined,
					},
				});
				await host.fire("session_shutdown", {});
				await worker.host.fire("session_shutdown", {});
			},
		);
	}
});

test("UCE-18 actual installed Pi parent offline serialization preserves real prompt/tools, temporary deltas, and structural rebuild records", async () => {
	await withWorkspace("uce18-parent-artifacts-", {}, async ({ cwd, agentDir }) => {
		const notifications: { message: string; type?: string }[] = [];
		const confirms: { title: string; message: string }[] = [];
		const uiContext = new Proxy(
			{
				select: async () => "Deny",
				confirm: async (title: string, message: string) => {
					confirms.push({ title, message });
					return true;
				},
				input: async () => undefined,
				editor: async () => undefined,
				notify: (message: string, type?: string) => {
					notifications.push({ message, type });
				},
				getEditorText: () => "",
			},
			{
				get(target, property: string | symbol) {
					if (property in target) return target[property as keyof typeof target];
					return () => undefined;
				},
			},
		) as unknown as ExtensionUIContext;

		const settings = SettingsManager.inMemory({
			cacheWarming: "off",
			retry: { enabled: false },
			compaction: { enabled: false },
		});
		const modelRuntime = await ModelRuntime.create({
			authPath: path.join(agentDir, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		const faux = fauxProvider({
			models: [{ id: "uce18-offline-parent", contextWindow: 100_000, maxTokens: 4_096 }],
			tokensPerSecond: 1_000_000,
		});
		modelRuntime.registerNativeProvider(faux.provider);
		const requests: { messages: Record<string, unknown>[] }[] = [];
		let responseCount = 0;
		faux.setResponses(
			Array.from({ length: 6 }, () => (context: TranscriptContext) => {
				requests.push(
					structuredClone({ messages: context.messages }) as unknown as {
						messages: Record<string, unknown>[];
					},
				);
				responseCount += 1;
				return fauxAssistantMessage(`UCE-18 offline parent response ${responseCount}`);
			}),
		);
		const structuralExtension = (pi: ExtensionAPI) => {
			pi.registerCommand("uce18-structural-change", {
				description: "Add a disposable MCP server registration to exercise real structural refresh.",
				handler: async () => {
					pi.registerMcpServer("playwright", {
						command: "node",
						args: ["-e", "process.exit(0)"],
					} as never);
				},
			});
		};
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: settings,
			extensionFactories: [
				(pi) =>
					void orchestratorExtension(pi, {
						contextDeltaOptions: { now: () => FIXED_NOW, idSeed: "uce18-real-parent" },
					}),
				createSubagentExtension(),
				structuralExtension,
			],
		});
		await resourceLoader.reload();
		const { session, extensionsResult } = await createAgentSession({
			cwd,
			agentDir,
			model: faux.getModel(),
			thinkingLevel: "off",
			modelRuntime,
			resourceLoader,
			sessionManager: SessionManager.inMemory(cwd, { id: "uce18-parent-real-session" }),
			settingsManager: settings,
		});
		assert.deepEqual(extensionsResult.errors, [], "the actual installed SDK loads the production extensions");
		await session.bindExtensions({ uiContext, mode: "rpc" });
		const systemMessageOf = (request: { messages: Record<string, unknown>[] }) => {
			const systems = request.messages.filter((message) => message.role === "system");
			assert.equal(systems.length, 1, "the actual Pi request carries one serialized system prompt message");
			return systems[0]!;
		};
		const assertRealPrefixStable = (): void => {
			for (let index = 1; index < requests.length; index += 1) {
				const previous = requests[index - 1]!;
				const current = requests[index]!;
				assert.equal(
					JSON.stringify(current.messages.slice(0, previous.messages.length)),
					JSON.stringify(previous.messages),
					`real parent request ${index + 1} rewrote the previously serialized transcript prefix`,
				);
			}
		};
		const deltaOccurrences = (request: { messages: Record<string, unknown>[] }, id: string): number =>
			(JSON.stringify(request.messages).match(new RegExp(id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gu")) ?? [])
				.length;
		const permissionDeltaId = "permission:rule:uce18-real-parent-deny:restricted:";
		try {
			await session.prompt("UCE-18 actual parent prompt before temporary restriction");
			assert.equal(requests.length, 1, "the real parent made exactly one model request");
			const realSystemPrompt = session.systemPrompt;
			assert.ok(realSystemPrompt.length > 500, "the installed SDK produces the full real parent prompt");
			assert.match(realSystemPrompt, /You are a coding assistant running inside pi/);
			assert.equal(realSystemPrompt.includes("UCE-18 STABLE PARENT SYSTEM PREFIX"), false);
			const activeTools = session.getActiveToolNames();
			for (const expected of ["read", "bash", "edit", "write"]) {
				assert.ok(activeTools.includes(expected), `the real SDK tool loadout includes ${expected}`);
			}
			const firstRequest = requests[0]!;
			const firstSystem = systemMessageOf(firstRequest);
			const toolsAdded = firstSystem.toolsAdded;
			assert.ok(Array.isArray(toolsAdded) && toolsAdded.length > 0, "the real request carries serialized tool schemas");
			const serializedToolNames = toolsAdded.map((tool) => (tool as { name: string }).name);
			assert.deepEqual(serializedToolNames, activeTools, "serialized tool schemas match the real SDK active tools");
			for (const tool of toolsAdded as { parameters?: { type?: string } }[]) {
				assert.equal(tool.parameters?.type, "object", "tool schemas come from the real SDK registry");
			}
			const firstSystemSha256 = sha256(JSON.stringify(firstSystem));
			const firstPromptSha256 = sha256(realSystemPrompt);
			const firstToolSchemaSha256 = sha256(JSON.stringify(toolsAdded));

			await session.prompt("/permissions restrict repo rule:uce18-real-parent-deny tool bash");
			assert.equal(confirms.length, 1, "restrict requires interactive user confirmation");
			assert.match(confirms[0]!.title, /Add exact permission deny/);
			assert.ok(
				notifications.some((entry) =>
					/Added exact repo deny rule:uce18-real-parent-deny/.test(entry.message),
				),
				JSON.stringify(notifications),
			);
			await session.prompt("UCE-18 actual parent prompt after temporary restriction");
			assert.equal(requests.length, 2);
			const secondRequest = requests[1]!;
			const secondSystem = systemMessageOf(secondRequest);
			assert.equal(
				sha256(JSON.stringify(secondSystem)),
				firstSystemSha256,
				"temporary permission change preserves the real serialized system/tool message bytes",
			);
			assert.equal(sha256(JSON.stringify(secondSystem.toolsAdded)), firstToolSchemaSha256);
			assert.equal(deltaOccurrences(secondRequest, permissionDeltaId), 1, "one bounded permission delta appears in the next real request");
			assertRealPrefixStable();

			const firstRestrictionBranch = session.sessionManager.getBranch();
			const permissionAudit = firstRestrictionBranch.find(
				(entry) =>
					entry.type === "custom" &&
					entry.customType === "orchestrator-context-delta" &&
					(entry.data as { action?: string; delta?: { deltaId?: string; kind?: string } }).action === "emitted" &&
					(entry.data as { delta?: { deltaId?: string; kind?: string } }).delta?.deltaId?.startsWith(permissionDeltaId),
			);
			assert.ok(permissionAudit, "the actual session branch records the emitted permission delta");
			assert.equal(
				(firstRestrictionBranch.filter(
					(entry) =>
						entry.type === "custom_message" &&
						entry.customType === CONTEXT_DELTA_MESSAGE_TYPE &&
						String(entry.content).includes(permissionDeltaId),
				)).length,
				1,
				"the permission delta is persisted once in the real session branch",
			);

			// Repeating the same restriction is rejected before emit; a further real
			// request must still contain the delta once and append without rewriting.
			await session.prompt("/permissions restrict repo rule:uce18-real-parent-deny tool bash");
			await session.prompt("UCE-18 actual parent prompt repeated after temporary restriction");
			assert.equal(requests.length, 3);
			assert.equal(deltaOccurrences(requests[2]!, permissionDeltaId), 1, "unchanged temporary state does not duplicate the delta");
			assert.equal(sha256(JSON.stringify(systemMessageOf(requests[2]!))), firstSystemSha256);
			assertRealPrefixStable();

			await session.prompt("/uce18-structural-change");
			const rebuildRecords = session.sessionManager
				.getBranch()
				.filter((entry) => entry.type === "custom" && entry.customType === "orchestrator-context-delta")
				.map((entry) => entry.data as Record<string, unknown>)
				.filter((data) => data.action === "rebuild");
			assert.equal(rebuildRecords.length, 1, "one real structural availability change records exactly one rebuild");
			const rebuild = rebuildRecords[0]!;
			assert.equal(rebuild.reason, "catalog-structure-version-change");
			assert.equal(rebuild.structureVersionBefore, 1);
			assert.equal(rebuild.structureVersionAfter, 2);
			assert.equal(rebuild.at, FIXED_NOW);
			assert.equal(rebuild.prefixBeforeSha256, rebuild.prefixAfterSha256);
			await session.prompt("/uce18-structural-change");
			assert.equal(
				session.sessionManager
					.getBranch()
					.filter((entry) => entry.type === "custom" && entry.customType === "orchestrator-context-delta")
					.map((entry) => entry.data as Record<string, unknown>)
					.filter((data) => data.action === "rebuild").length,
				1,
				"unchanged availability does not duplicate the structural rebuild record",
			);
			await session.prompt("UCE-18 actual parent prompt after structural change");
			assert.equal(requests.length, 4);
			assert.equal(sha256(JSON.stringify(systemMessageOf(requests[3]!))), firstSystemSha256);
			assert.equal(deltaOccurrences(requests[3]!, permissionDeltaId), 1);
			assertRealPrefixStable();

			const requestHashes = requests.map((request) => sha256(JSON.stringify(request.messages)));
			await recordEvidence("parent-catalog-context", {
				artifact: "actual-installed-pi-sdk-parent",
				installedPiVersion: execFileSync("pi", ["--version"], { encoding: "utf8" }).trim(),
				parentSessionId: "session:uce18-parent-artifacts",
				repoId: resolveRepoPolicyContext(cwd).id,
				systemPromptSha256: firstPromptSha256,
				systemMessageSha256: firstSystemSha256,
				toolSchemaSha256: firstToolSchemaSha256,
				toolNames: serializedToolNames,
				activeTools,
				requestMessageSha256s: requestHashes,
				permissionDeltaId,
				permissionDeltaRequestCounts: requests.map((request) => deltaOccurrences(request, permissionDeltaId)),
				confirmationTitles: confirms.map((entry) => entry.title),
				structuralRebuild: rebuild,
				structuralRebuildRecords: rebuildRecords.length,
				format: "actual installed Pi provider transcript context (real generated system prompt and tool schemas)",
			});
		} finally {
			session.dispose();
			await modelRuntime.settleCredentialWrites();
		}
	});
});

test("UCE-18 real RPC worker marks missing provider usage fields unknown instead of fabricating zero", async () => {
	await withWorkspace("uce18-real-unknown-usage-", {}, async ({ root, cwd, agentDir }) => {
		const providerPath = await writeOfflineProvider(root);
		const artifactDir = path.join(root, "worker-requests");
		const script = [
			{
				text: "done",
				usage: {
					input: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 10,
					cost: { input: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		];
		await withEnv(
			{
				PI_SUBAGENT_WORKER_EXTENSIONS: providerPath,
				UCE18_OFFLINE_SCRIPT: JSON.stringify(script),
				UCE18_ARTIFACT_DIR: artifactDir,
			},
			async () => {
				const { host } = await startParentHost({
					cwd,
					agentDir,
					sessionId: "session:uce18-real-unknown-usage",
					spawnRpc: realPiSpawner().spawnRpc,
					select: async () => "Deny",
					activeTools: ["read", "bash", "write", "subagent", "subagent_wait"],
				});
				const started = await host.callTool("subagent", {
					task: "UCE-18 missing usage evidence",
					role: "coder",
					tools: ["bash"],
					capabilities: [],
					maxTurns: 2,
					handoff: "standalone",
				});
				const run = started.details as unknown as RunRecordShape;
				const finished = await waitForRun(agentDir, "session:uce18-real-unknown-usage", run.id);
				assert.equal(finished.status, "completed", `${finished.error} | ${JSON.stringify(finished)}`);
				const runUsage = finished.usage as Record<string, unknown> | undefined;
				assert.ok(runUsage, "the run keeps an explicit unknown usage record");
				assert.equal(runUsage.input, 10);
				assert.equal(runUsage.cacheRead, 0);
				assert.equal(runUsage.cacheWrite, 0);
				assert.equal(runUsage.output, null, "missing output must stay unknown, not equal zero");
				assert.equal(runUsage.totalTokens, 10);
				assert.equal(runUsage.cost, 0, "the provider's explicit zero cost stays a known measured value");
				assert.equal(runUsage.promptTokens, 10);
				assert.equal(runUsage.cacheHitRate, 0);
				assert.equal(runUsage.incomplete, true);
				assert.ok(
					Array.isArray(runUsage.warnings) &&
						runUsage.warnings.some((warning) => /missing|corrupt/i.test(String(warning))),
					JSON.stringify(runUsage.warnings),
				);
				const sessionEntries = await workerSessionEntries(finished.runDir);
				const assistantMessages = sessionEntries
					.filter((entry) => entry.type === "message" && (entry.message as { role?: string }).role === "assistant")
					.map((entry) => entry.message as Record<string, unknown>);
				assert.ok(assistantMessages.length > 0);
				const assistantUsage = assistantMessages[0]!.usage as Record<string, unknown> | undefined;
				assert.ok(assistantUsage && !Object.prototype.hasOwnProperty.call(assistantUsage, "output"));
				const artifacts = await requestArtifacts(artifactDir);
				assert.equal(artifacts.length, 1);
				await recordEvidence("real-rpc-unknown-usage", {
					workerId: run.id,
					runId: run.id,
					taskId: finished.recovery?.taskId ?? run.id,
					parentSessionId: "session:uce18-real-unknown-usage",
					repoId: resolveRepoPolicyContext(cwd).id,
					usage: runUsage,
					hashes: {
						request01: await fileHash(artifacts[0]!.file),
						session: await fileHash(
							path.join(
								finished.runDir,
								"session",
								(await readdir(path.join(finished.runDir, "session"))).find((file) => file.endsWith(".jsonl"))!,
							),
						),
					},
				});
				await host.fire("session_shutdown", {});
			},
		);
	});
});

function replayWorkerLaunch(cwd: string, parentSessionId: string, overrides: Partial<WorkerLaunchRecord> = {}): WorkerLaunchRecord {
	const repo = resolveRepoPolicyContext(cwd);
	return {
		parentSessionId,
		workerId: "worker:uce18-replay",
		runId: "run:uce18-replay-a",
		taskId: "task:uce18-replay-a",
		repoId: repo.id,
		repoPolicyFile: repo.filePath,
		role: "coder",
		mode: "implement",
		modeSource: "explicit",
		tools: ["bash"],
		integrations: ["local", "git"],
		capabilityCeiling: ["git:push"],
		policyVersion: 1,
		...overrides,
	};
}

function replayWorkerRequest(launch: WorkerLaunchRecord): Record<string, unknown> {
	return {
		operation: "shell:git:push",
		toolId: "bash",
		integrationId: "git",
		approvalScopeKey: "approval:uce18-replay",
		grantScopeKey: "grant:uce18-replay",
		invocationScopeKey: "invocation:uce18-replay",
		policyFingerprint: launch.policyFingerprint ?? `policy:${launch.policyVersion ?? 1}`,
		policyVersion: launch.policyVersion ?? 1,
		context: {
			sessionId: launch.runId,
			parentSessionId: launch.parentSessionId,
			workerId: launch.workerId,
			runId: launch.runId,
			taskId: launch.taskId,
			repoId: launch.repoId,
			actor: "worker",
			role: launch.role,
			mode: launch.mode,
			modeSource: launch.modeSource ?? "explicit",
			toolId: "bash",
			integrationId: "git",
			policyVersion: launch.policyVersion ?? 1,
			catalogVersion: 1,
		},
		capabilities: ["git:push"],
	};
}

test("UCE-18 cross-task/run grant replay, duplicate deltas, restart, and legacy skill unlocks stay inert", async () => {
	await withWorkspace("uce18-replay-", {}, async ({ cwd, agentDir, sessionFile }) => {
		const answers = ["Allow once", "Deny", "Allow for session"];
		const { host, selects } = await startParentHost({
			cwd,
			agentDir,
			sessionId: "session:uce18-replay",
			sessionFile,
			select: async () => answers.shift() ?? "Deny",
		});
		const push = (target: FakeHost, id: string) =>
			fireTool(target, { toolName: "bash", toolCallId: id, input: { command: "git push origin main" } });
		const [raceA, raceB] = await Promise.all([push(host, "call:race-a"), push(host, "call:race-b")]);
		assert.equal(selects.length, 1, "racing once calls share one decision");
		assert.equal([raceA, raceB].filter((result) => result === undefined).length, 1, "once is consumed atomically");
		assert.equal([raceA, raceB].filter(blocked).length, 1);
		await host.fire("session_tree", {});
		const afterOnce = await push(host, "call:after-once-tree");
		assert.ok(blocked(afterOnce), "completed once grant is not replayed after reconstruction");
		assert.equal(selects.length, 2);
		assert.equal(await push(host, "call:session-grant"), undefined);
		assert.equal(selects.length, 3);
		await host.fire("session_tree", {});
		assert.equal(await push(host, "call:same-session-reuse"), undefined);
		assert.equal(selects.length, 3, "same-session exact grant reuse needs no prompt");
		await host.fire("session_shutdown", {});

		const restartPrompts: string[] = [];
		const restarted = await startParentHost({
			cwd,
			agentDir,
			sessionId: "session:uce18-replay-restarted",
			sessionFile: path.join(agentDir, "restarted.jsonl"),
			select: async (title) => {
				restartPrompts.push(title);
				return "Deny";
			},
		});
		assert.ok(blocked(await push(restarted.host, "call:after-restart")), "session grant does not replay after restart");
		assert.equal(restartPrompts.length, 1);
		await restarted.host.fire("session_shutdown", {});

		const workerParentSession = "session:uce18-replay-worker-parent";
		const workerAnswers = ["Allow for session", "Deny"];
		const workerSelects: string[] = [];
		const workerParent = await startParentHost({
			cwd,
			agentDir,
			sessionId: workerParentSession,
			sessionFile: path.join(agentDir, "worker-parent.jsonl"),
			select: async (title) => {
				workerSelects.push(title);
				return workerAnswers.shift() ?? "Deny";
			},
		});
		const launchA = replayWorkerLaunch(cwd, workerParentSession);
		const requestA = replayWorkerRequest(launchA);
		const infoA = {
			request: requestA as never,
			launch: launchA as never,
			requestedCapabilities: ["git:push"],
			prompt: "fixture",
			options: ["Allow once", "Allow for session", "Deny"],
		};
		const granted = await requestWorkerAuthorization(workerParent.host.pi, infoA, workerParent.host.ctx as never);
		assert.equal(granted.allowed, true, granted.reason);
		assert.equal(granted.duration, "session");
		assert.equal(workerSelects.length, 1);
		assert.equal(validateExactWorkerGrant(granted.grant, requestA as never, launchA as never, ["git:push"], "session").ok, true);
		const reused = await requestWorkerAuthorization(workerParent.host.pi, infoA, workerParent.host.ctx as never);
		assert.equal(reused.allowed, true);
		assert.equal(workerSelects.length, 1, "same worker/run/task scope reuses its exact grant");

		const launchB = replayWorkerLaunch(cwd, workerParentSession, {
			workerId: "worker:uce18-replay-b",
			runId: "run:uce18-replay-b",
			taskId: "task:uce18-replay-b",
		});
		const requestB = replayWorkerRequest(launchB);
		const crossRun = await requestWorkerAuthorization(
			workerParent.host.pi,
			{
				request: requestB as never,
				launch: launchB as never,
				requestedCapabilities: ["git:push"],
				prompt: "fixture",
				options: ["Allow once", "Allow for session", "Deny"],
			},
			workerParent.host.ctx as never,
		);
		assert.equal(crossRun.allowed, false, "cross-run/task reuse must deny");
		assert.equal(workerSelects.length, 2, "different run/task scope requires fresh explicit decision");
		const replayGrant = validateExactWorkerGrant(granted.grant, requestB as never, launchB as never, ["git:push"], "session");
		assert.equal(replayGrant.ok, false);
		if (!replayGrant.ok) assert.match(replayGrant.reason, /worker|run|task|mismatch/i);
		const launchC = { ...launchA, parentSessionId: "session:uce18-replay-other-parent" };
		const crossParent = await requestWorkerAuthorization(
			workerParent.host.pi,
			{
				request: replayWorkerRequest(launchC) as never,
				launch: launchC as never,
				requestedCapabilities: ["git:push"],
				prompt: "fixture",
				options: ["Allow once", "Allow for session", "Deny"],
			},
			workerParent.host.ctx as never,
		);
		assert.equal(crossParent.allowed, false, "parent session identity mismatch must deny");
		assert.equal(workerSelects.length, 2, "parent mismatch denies before prompting");
		await workerParent.host.fire("session_shutdown", {});

		const deltaHost = createFakeHost({ sessionId: "run:uce18/task:uce18" });
		const runtime = registerContextDeltaRuntime(deltaHost.pi, {
			actor: "parent",
			contextId: "run:uce18/task:uce18",
			idSeed: "uce18-fixed",
			now: () => FIXED_NOW,
		});
		runtime.build({ prefix: "STABLE PARENT PREFIX", structureVersion: 1 });
		const deltaInput = {
			kind: "permission" as const,
			deltaId: "permission:git:push:replay-fixed",
			payload: { capability: "git:push", scope: "session", state: "granted" },
		};
		const delta = runtime.publish(deltaInput);
		assert.ok(delta);
		assert.equal(runtime.deliver(delta), true);
		assert.equal(runtime.deliver(delta), false, "duplicate delta replay has no effect");
		assert.equal(deltaHost.messages.length, 1, "duplicate delta delivery created no extra message");
		const suppressed = deltaHost.appended
			.filter((entry) => entry.customType === "orchestrator-context-delta")
			.map((entry) => entry.data as Record<string, unknown>)
			.filter((data) => data.action === "suppressed");
		assert.equal(suppressed.at(-1)?.reason, "duplicate-delta-id");
		runtime.rebuild({ reason: "sdk-compaction", prefix: "STABLE PARENT PREFIX", structureVersion: 1 });
		assert.equal(runtime.deliver(delta), false, "compaction does not re-open duplicate delivery");
		const branch = [
			{
				type: "custom",
				id: "delta-audit",
				customType: "orchestrator-context-delta",
				data: { action: "emitted", at: FIXED_NOW, contextId: "run:uce18/task:uce18", delta, fingerprint: sha256(JSON.stringify(delta.payload)) },
			},
			{
				type: "custom_message",
				id: "delta-message",
				customType: CONTEXT_DELTA_MESSAGE_TYPE,
				content: "persisted delta",
				display: false,
				details: { delta },
			},
		];
		const restartHost = createFakeHost({ sessionId: "run:uce18/task:uce18", branch });
		const restartedRuntime = registerContextDeltaRuntime(restartHost.pi, {
			actor: "parent",
			contextId: "run:uce18/task:uce18",
			idSeed: "uce18-fixed",
			now: () => FIXED_NOW,
		});
		await restartHost.fire("session_start", { reason: "startup" });
		assert.equal(restartedRuntime.getState().delivered.length, 1, "restart restores delivered delta ids");
		assert.equal(restartedRuntime.deliver(delta), false, "duplicate delta after restart suppresses");
		assert.equal(restartedRuntime.getState().suppressions.at(-1)?.reason, "duplicate-delta-id");
		const otherRuntime = registerContextDeltaRuntime(createFakeHost({ sessionId: "run:uce18-other/task:uce18-other" }).pi, {
			actor: "parent",
			contextId: "run:uce18-other/task:uce18-other",
			idSeed: "uce18-fixed",
			now: () => FIXED_NOW,
		});
		assert.equal(otherRuntime.getState().delivered.length, 0, "deltas are not shared across run/task contexts");

		const historical = await startParentHost({
			cwd,
			agentDir,
			sessionId: "session:uce18-historical-skill",
			sessionFile: path.join(agentDir, "historical.jsonl"),
			branch: [
				{
					type: "custom",
					id: "historical-skill-unlock",
					customType: POLICY_SKILL_UNLOCK_ENTRY_TYPE,
					data: { skill: "implement", state: "active", workflowId: "workflow:legacy" },
				},
			],
			hasUI: false,
		});
		const legacySkillRead = await fireTool(historical.host, {
			toolName: "read",
			toolCallId: "call:uce18-legacy-skill",
			input: { path: "skills/implement/SKILL.md" },
		});
		assert.ok(blocked(legacySkillRead), "historical skill unlock entries grant nothing");
		assert.match((legacySkillRead as { reason?: string }).reason ?? "", /user-only|implement/i);
		await historical.host.fire("session_shutdown", {});

		await recordEvidence("replay", {
			parentSessionId: "session:uce18-replay",
			workerParentSessionId: workerParentSession,
			onceRacePrompts: 1,
			onceRaceAllowedCount: [raceA, raceB].filter((result) => result === undefined).length,
			sessionGrantReusedAfterTree: true,
			restartPrompts: restartPrompts.length,
			workerGrantId: granted.grant?.grantId,
			workerGrantRunId: launchA.runId,
			workerGrantTaskId: launchA.taskId,
			crossRunAllowed: crossRun.allowed,
			crossRunReplayValidation: replayGrant.ok ? "ok" : replayGrant.reason,
			crossParentAllowed: crossParent.allowed,
			workerPromptCount: workerSelects.length,
			deltaId: delta.deltaId,
			duplicateSuppressions: runtime.getState().suppressions.map((entry) => entry.reason),
			restartDuplicateSuppression: restartedRuntime.getState().suppressions.at(-1)?.reason,
			historicalSkillBlocked: blocked(legacySkillRead),
			historicalReason: (legacySkillRead as { reason?: string }).reason,
		});
	});
});

test("UCE-18 worker once grant replay across child restart stays consumed and response-scope bound", async () => {
	await withWorkspace("uce18-worker-once-restart-", {}, async ({ cwd, agentDir }) => {
		const launch = replayWorkerLaunch(cwd, "session:uce18-worker-once-restart", {
			workerId: "worker:uce18-once-restart",
			runId: "run:uce18-once-restart",
			taskId: "task:uce18-once-restart",
		});
		const createChild = async (
			sessionFile: string,
			branch: Record<string, unknown>[],
			responder: (request: Record<string, unknown>) => string,
		): Promise<FakeHost> => {
			const host = createFakeHost({
				sessionId: launch.runId,
				sessionFile,
				cwd,
				hasUI: true,
				trusted: true,
				branch,
				mode: "rpc",
			});
			host.ctx.ui.select = async (title: string) => {
				if (!title.startsWith(WORKER_AUTHORIZATION_PREFIX)) return "Deny";
				return responder(
					JSON.parse(title.slice(WORKER_AUTHORIZATION_PREFIX.length)) as Record<string, unknown>,
				);
			};
			await withEnv(
				{
					PI_SUBAGENT_CHILD: "1",
					PI_SUBAGENT_RPC: "1",
					PI_SUBAGENT_ROLE: launch.role,
					PI_ORCHESTRATOR_ROLE: "worker",
					[WORKER_LAUNCH_ENV]: JSON.stringify(launch),
				},
				async () => {
					Object.assign(host.pi, {
						getFlag: () => undefined,
						getActiveTools: () => [...launch.tools],
						getThinkingLevel: () => "medium",
						registerMessageRenderer: () => undefined,
						registerEntryRenderer: () => undefined,
					});
					createSubagentExtension({})(host.pi);
					await host.fire("session_start", {});
				},
			);
			return host;
		};
		const capabilitiesOf = (request: Record<string, unknown>): string[] =>
			Array.isArray(request.capabilities)
				? request.capabilities.filter((entry): entry is string => typeof entry === "string")
				: [];
		let serializedOnceResponse: string | undefined;
		let consumedGrantId: string | undefined;
		let firstRequest: Record<string, unknown> | undefined;
		const firstChild = await createChild(
			path.join(agentDir, "worker-once-first.jsonl"),
			[],
			(request) => {
				firstRequest = request;
				const grant = createExactWorkerGrant(
					request as unknown as Parameters<typeof createExactWorkerGrant>[0],
					launch,
					capabilitiesOf(request),
					"once",
				);
				consumedGrantId = grant.grantId;
				serializedOnceResponse = JSON.stringify({ allowed: true, duration: "once", grant });
				return serializedOnceResponse;
			},
		);
		const firstPush = await fireTool(firstChild, {
			toolName: "bash",
			toolCallId: "call:uce18-worker-once-first",
			input: { command: "git push origin main" },
		});
		assert.equal(firstPush, undefined, "the first explicit once approval allows one execution");
		assert.ok(serializedOnceResponse, "the first child must serialize a once response");
		assert.ok(consumedGrantId, "the first child must issue a once grant id");
		assert.ok(typeof firstRequest?.requestNonce === "string", "the protected request binds a fresh nonce");
		const consumedEntries = firstChild.appended.filter(
			(entry) => entry.customType === WORKER_GRANT_CONSUMED_ENTRY_TYPE,
		);
		assert.equal(consumedEntries.length, 1, "the consumed once grant is persisted on the worker branch");
		assert.equal((consumedEntries[0]!.data as Record<string, unknown>).grantId, consumedGrantId);
		await firstChild.fire("session_shutdown", {});

		// A reconstructed child process with the same launch identity receives the
		// exact serialized once response: its fresh request scope/nonce must deny it.
		const replayedResponseChild = await createChild(
			path.join(agentDir, "worker-once-replayed-response.jsonl"),
			[],
			() => serializedOnceResponse!,
		);
		const replayedResponse = await fireTool(replayedResponseChild, {
			toolName: "bash",
			toolCallId: "call:uce18-worker-once-replayed-response",
			input: { command: "git push origin main" },
		});
		assert.ok(blocked(replayedResponse), "replaying the serialized once response in a reconstructed child must deny");
		await replayedResponseChild.fire("session_shutdown", {});

		// Reconstruct from the durable branch containing the consumed grant record and
		// answer with a fresh scope bound to the same consumed grant id: still denied.
		const branch = firstChild.appended.map((entry, index) => ({
			type: "custom",
			id: `uce18-worker-once-entry-${index}`,
			parentId: index === 0 ? null : `uce18-worker-once-entry-${index - 1}`,
			timestamp: new Date(0).toISOString(),
			customType: entry.customType,
			data: entry.data,
		}));
		const restartedChild = await createChild(
			path.join(agentDir, "worker-once-restarted.jsonl"),
			branch,
			(request) =>
				JSON.stringify({
					allowed: true,
					duration: "once",
					grant: createExactWorkerGrant(
						request as unknown as Parameters<typeof createExactWorkerGrant>[0],
						launch,
						capabilitiesOf(request),
						"once",
						consumedGrantId,
					),
				}),
		);
		const restartedReplay = await fireTool(restartedChild, {
			toolName: "bash",
			toolCallId: "call:uce18-worker-once-restarted",
			input: { command: "git push origin main" },
		});
		assert.ok(blocked(restartedReplay), "a consumed worker once grant id stays consumed after branch reconstruction");
		await restartedChild.fire("session_shutdown", {});

		await recordEvidence("worker-once-restart-replay", {
			parentSessionId: launch.parentSessionId,
			workerId: launch.workerId,
			runId: launch.runId,
			taskId: launch.taskId,
			repoId: launch.repoId,
			consumedGrantId,
			consumedEntryCustomType: WORKER_GRANT_CONSUMED_ENTRY_TYPE,
			consumedEntryPersisted: consumedEntries.length,
			requestNonceBound: typeof firstRequest?.requestNonce === "string",
			replayedSerializedResponseDenied: blocked(replayedResponse),
			restartedBranchReplayDenied: blocked(restartedReplay),
		});
	});
});

test("UCE-18 migration-release warnings and exact conversion, worker-grant, override, and skill-reactivation paths are observed", async () => {
	const SENTINEL = "uce18-synthetic-token-7c2a";
	await withWorkspace(
		"uce18-migration-",
		{
			PI_ALLOW_CAPABILITIES: "git:push,env:deploy,*",
			PI_SUBAGENT_CAPABILITIES: "git:push,system:sudo",
		},
		async ({ cwd, agentDir, sessionFile }) => {
			const branch = [
				{
					type: "custom",
					id: "legacy-override-evidence",
					customType: GATE_OVERRIDE_ENTRY_TYPE,
					data: { version: GATE_VERSION, action: "grant", reason: "historical", at: 10 },
				},
				{
					type: "custom",
					id: "legacy-skill-unlock-evidence",
					customType: POLICY_SKILL_UNLOCK_ENTRY_TYPE,
					data: { skill: "implement", at: 11 },
				},
			];
			let selectCalls = 0;
			const { host } = await startParentHost({
				cwd,
				agentDir,
				sessionId: "session:uce18-migration",
				sessionFile,
				branch,
				confirm: async () => true,
				select: async () => {
					selectCalls += 1;
					return "Deny";
				},
			});
			const warnings = host.notifications.filter((entry) => entry.type === "warning").map((entry) => entry.message);
			assert.ok(
				warnings.some(
					(message) =>
						/PI_ALLOW_CAPABILITIES/.test(message) &&
						/ignored|no authority/i.test(message) &&
						/git:push/.test(message) &&
						/env:deploy/.test(message) &&
						/\*/.test(message) &&
						/\/permissions migration/.test(message),
				),
				JSON.stringify(warnings),
			);
			assert.ok(
				warnings.some(
					(message) =>
						/PI_SUBAGENT_CAPABILITIES/.test(message) &&
						/ignored|no authority/i.test(message) &&
						/system:sudo/.test(message) &&
						/WorkerGrant/.test(message),
				),
				JSON.stringify(warnings),
			);
			assert.ok(
				warnings.some(
					(message) =>
						/historical|legacy/i.test(message) && /override/i.test(message) && /skill/i.test(message) && /evidence|no authority/i.test(message),
				),
				JSON.stringify(warnings),
			);
			assert.equal(warnings.some((message) => message.includes(SENTINEL)), false);

			const legacyDenied = await fireTool(host, {
				toolName: "bash",
				toolCallId: "call:uce18:legacy-push",
				input: { command: "git push origin main" },
			});
			assert.ok(blocked(legacyDenied), "legacy env including * remains inert");
			assert.match((legacyDenied as { reason?: string }).reason ?? "", /git:push/);
			assert.equal(selectCalls, 1);

			const report = await runPermissions(host, "migration");
			assert.match(report, /Legacy authority migration report/);
			assert.match(report, /PI_ALLOW_CAPABILITIES/);
			assert.match(report, /exact capability "git:push"/);
			assert.match(report, /exact capability "env:deploy"/);
			assert.match(report, /wildcard "\*".*never auto-converted/i);
			assert.match(report, /\/permissions convert parent-env git:push/);
			assert.match(report, /PI_SUBAGENT_CAPABILITIES/);
			assert.match(report, /exact capability "system:sudo"/);
			assert.match(report, /WorkerGrant/);
			assert.match(report, /Historical override entries: 1/);
			assert.match(report, /Historical skill unlock entries: 1/);
			assert.match(report, /\/skill-workflow resume|\/skill:<name>|skill:implement/i);
			assert.equal(report.includes(SENTINEL), false, "migration report redacts secret-like tokens");

			const sessionPolicy = sessionPolicyFile(sessionFile);
			assert.match(await runPermissions(host, "convert parent-env * rule:uce18-wildcard"), /wildcard|exact/i);
			assert.match(await runPermissions(host, "convert worker-env git:push rule:uce18-worker"), /worker-env|WorkerGrant|explicit/i);
			assert.match(await runPermissions(host, "convert parent-env system:sudo rule:uce18-sudo"), /PI_ALLOW_CAPABILITIES|not.*present/i);
			await assert.rejects(() => readFile(sessionPolicy, "utf8"));

			const converted = await runPermissions(host, "convert parent-env git:push rule:uce18-migrated-push");
			assert.match(converted, /Converted/i);
			const policyDocument = await readJson<{ version: number; rules: Record<string, unknown>[] }>(sessionPolicy);
			assert.equal(policyDocument.version, 1);
			assert.equal(policyDocument.rules.length, 1);
			assert.deepEqual(policyDocument.rules[0], {
				id: "rule:uce18-migrated-push",
				effect: "allow",
				duration: "session",
				capabilityId: "git:push",
				repoId: resolveRepoPolicyContext(cwd).id,
				createdBy: "user",
			});
			assert.equal(
				await fireTool(host, {
					toolName: "bash",
					toolCallId: "call:uce18:converted-push",
					input: { command: "git push origin main" },
				}),
				undefined,
			);
			assert.equal(selectCalls, 1);
			const unconverted = await fireTool(host, {
				toolName: "bash",
				toolCallId: "call:uce18:unconverted-deploy",
				input: { command: "terraform apply -auto-approve" },
			});
			assert.ok(blocked(unconverted), "wildcard and other legacy entries are never auto-converted");
			assert.match((unconverted as { reason?: string }).reason ?? "", /env:deploy/);
			assert.equal(selectCalls, 2);

			await host.fire("input", { text: "/gate override uce18 migration evidence", source: "interactive" });
			const overrideAudit = host.appended.find((entry) => entry.customType === GATE_OVERRIDE_ENTRY_TYPE);
			assert.ok(overrideAudit);
			assert.equal((overrideAudit.data as Record<string, unknown>).activatedBy, "user");
			assert.equal((overrideAudit.data as Record<string, unknown>).scope, "soft-workflow");

			const lockedBefore = await fireTool(host, {
				toolName: "read",
				toolCallId: "call:uce18:locked-before",
				input: { path: "skills/implement/SKILL.md" },
			});
			assert.ok(blocked(lockedBefore), "historical skill unlock entries do not grant authority");
			assert.deepEqual(await inputCommand(host, "/skill:implement agent reactivation", "extension"), { action: "handled" });
			assert.equal(
				host.appended.some((entry) => entry.customType === POLICY_SKILL_WORKFLOW_ENTRY_TYPE),
				false,
				"agent input cannot activate a skill workflow",
			);
			assert.equal(
				await inputCommand(host, "/skill:implement explicit migration reactivation", "interactive"),
				undefined,
				"user skill expansion continues after workflow activation",
			);
			const workflowEntry = host.appended.findLast((entry) => entry.customType === POLICY_SKILL_WORKFLOW_ENTRY_TYPE);
			assert.ok(workflowEntry);
			const workflowData = workflowEntry.data as Record<string, unknown>;
			assert.equal(workflowData.skillId, "implement");
			assert.equal(workflowData.state, "active");
			assert.equal(workflowData.activatedBy, "user");
			const workflowId = String(workflowData.workflowId);
			assert.match(workflowId, /^workflow:/);
			assert.equal(
				await fireTool(host, {
					toolName: "read",
					toolCallId: "call:uce18:unlocked",
					input: { path: "skills/implement/SKILL.md" },
				}),
				undefined,
			);
			assert.deepEqual(
				await inputCommand(host, `/skill-workflow complete implement ${workflowId}`, "interactive"),
				{ action: "handled" },
			);
			const completionEntry = host.appended.findLast((entry) => entry.customType === POLICY_SKILL_WORKFLOW_ENTRY_TYPE);
			assert.equal((completionEntry?.data as Record<string, unknown>).state, "completed");
			const relocked = await fireTool(host, {
				toolName: "read",
				toolCallId: "call:uce18:relocked",
				input: { path: "skills/implement/SKILL.md" },
			});
			assert.ok(blocked(relocked), "workflow completion relocks the user-only skill");

			await recordEvidence("migration-paths", {
				parentSessionId: "session:uce18-migration",
				repoId: resolveRepoPolicyContext(cwd).id,
				warnings,
				reportSha256: sha256(report),
				report,
				convertedRule: policyDocument.rules[0],
				sessionPolicyFileSha256: (await fileHash(sessionPolicy)).sha256,
				promptCounts: { legacyDenied: 1, convertedPush: 1, unconvertedDeploy: 2 },
				workerGrantPathObserved: /WorkerGrant/.test(warnings.join("\n")),
				overrideAudit: overrideAudit.data,
				workflow: { workflowId, agentReactivationCreated: false, activatedBy: workflowData.activatedBy, completed: true },
			});
			await host.fire("session_shutdown", {});
		},
	);
});
