/**
 * Guided integration checks and actions.
 *
 * Local checks only inspect environment-variable presence, executable presence,
 * file existence, and config shape; they never print secret values and never
 * touch the network. They also never claim connectivity: results carry explicit
 * presence/configuration/authentication/verification evidence and stay
 * `unverified` until a consent-gated probe succeeds.
 *
 * Every network or process probe asks for explicit confirmation immediately
 * before running, is bounded by a timeout, reports only status (never command
 * or response output), and redacts known secret values from diagnostics.
 */

import { accessSync, constants as fsConstants, existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	INTEGRATION_IDS,
	INTEGRATION_LABELS,
	type IntegrationCheckResult,
	type IntegrationId,
} from "./constants.ts";
import { readJsonObjectSnapshot } from "./fs-safe.ts";

export type IntegrationPresence = "present" | "missing" | "unknown";
export type IntegrationConfiguration = "configured" | "missing" | "partial" | "invalid";
export type IntegrationAuthentication =
	| "configured"
	| "missing"
	| "invalid"
	| "unknown"
	| "not-applicable";
export type IntegrationVerification = "unverified" | "verified" | "failed" | "skipped";

export interface IntegrationEvidence {
	presence: IntegrationPresence;
	configuration: IntegrationConfiguration;
	authentication: IntegrationAuthentication;
	verification: IntegrationVerification;
}

export interface DetailedIntegrationCheckResult extends IntegrationCheckResult {
	evidence: IntegrationEvidence;
}

export interface IntegrationCheckOptions {
	env?: NodeJS.ProcessEnv;
	cwd: string;
	agentDir: string;
	trusted?: boolean;
	now?: Date;
}

export interface IntegrationExecResult {
	stdout?: string;
	stderr?: string;
	code?: number;
	killed?: boolean;
	truncated?: boolean;
}

export type IntegrationExec = (
	command: string,
	args: string[],
	options?: { timeout?: number; signal?: AbortSignal },
) => Promise<IntegrationExecResult>;

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const JIRA_DEFAULT_TOKEN_FILE = "/run/secrets/jira_token";

const SECRET_ENV_NAME =
	/(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|PAT|CREDENTIALS?|API_KEY|ACCESS_KEY|PRIVATE_KEY|AUTH)(?:_|$)/i;
const NON_SECRET_ENV_SUFFIX = /_(?:FILE|PATH|DIR|URL)$/i;

class ProbeTimeoutError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TimeoutError";
	}
}

function envString(env: NodeJS.ProcessEnv, key: string): string {
	const value = env[key];
	return typeof value === "string" ? value.trim() : "";
}

function hasFile(file: string): boolean {
	try {
		return statSync(file).isFile();
	} catch {
		return false;
	}
}

function nonEmptyFile(file: string): boolean {
	try {
		const stat = statSync(file);
		return stat.isFile() && stat.size > 0;
	} catch {
		return false;
	}
}

function findExecutable(command: string, env: NodeJS.ProcessEnv): IntegrationPresence {
	const rawPath = env.PATH;
	if (typeof rawPath !== "string") return "unknown";
	const dirs = rawPath.split(path.delimiter).filter((dir) => dir.length > 0);
	if (dirs.length === 0) return "unknown";
	const suffixes = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
	for (const dir of dirs) {
		for (const suffix of suffixes) {
			const candidate = path.join(dir, `${command}${suffix}`);
			try {
				accessSync(candidate, fsConstants.X_OK);
				if (statSync(candidate).isFile()) return "present";
			} catch {
				// keep searching
			}
		}
	}
	return "missing";
}

function evidence(
	presence: IntegrationPresence,
	configuration: IntegrationConfiguration,
	authentication: IntegrationAuthentication,
	verification: IntegrationVerification = "unverified",
): IntegrationEvidence {
	return { presence, configuration, authentication, verification };
}

function detailed(
	base: Omit<DetailedIntegrationCheckResult, "evidence">,
	evidenceValue: IntegrationEvidence,
): DetailedIntegrationCheckResult {
	return { ...base, evidence: evidenceValue };
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Map a safe-storage error to a fixed diagnostic category. Never include the
 * original error message: parser errors can echo file contents containing
 * credentials.
 */
function diagnosticCategory(error: unknown): string {
	const code =
		error && typeof error === "object" && "code" in error
			? (error as { code?: unknown }).code
			: undefined;
	switch (code) {
		case "invalid-json":
			return "invalid JSON";
		case "invalid-config":
			return "invalid configuration";
		case "invalid-path":
			return "invalid path";
		case "symlink":
			return "unsafe symbolic link";
		case "unreadable":
			return "file could not be read";
		case "stale":
			return "file changed while reading";
		default:
			return "file could not be checked";
	}
}

/**
 * Parse a Jira base URL. PATs are only ever sent to an explicit HTTPS origin;
 * embedded credentials, query strings, fragments, and plaintext HTTP are
 * rejected before any token file is read or request is made.
 */
function parseJiraHttpsBaseUrl(baseUrl: string): URL | null {
	if (!baseUrl) return null;
	try {
		const parsed = new URL(baseUrl);
		if (
			parsed.protocol !== "https:" ||
			!parsed.hostname ||
			parsed.username ||
			parsed.password ||
			parsed.search ||
			parsed.hash
		) {
			return null;
		}
		return parsed;
	} catch {
		return null;
	}
}

/**
 * Collect candidate secret values from the environment (excluding path/url-like
 * values) plus explicit extras such as a token read for a Jira probe. Values are
 * only ever used for substring redaction and are never returned in results.
 */
export function collectSecretValues(env: NodeJS.ProcessEnv, extra: readonly unknown[] = []): string[] {
	const values = new Set<string>();
	for (const [name, raw] of Object.entries(env)) {
		if (typeof raw !== "string") continue;
		if (!SECRET_ENV_NAME.test(name) || NON_SECRET_ENV_SUFFIX.test(name)) continue;
		const trimmed = raw.trim();
		if (trimmed.length >= 4) values.add(trimmed);
	}
	for (const item of extra) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim();
		if (trimmed.length >= 4) values.add(trimmed);
	}
	return [...values].sort((a, b) => b.length - a.length);
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
	let result = text;
	for (const secret of secrets) {
		if (!secret || secret.length < 4) continue;
		result = result.split(secret).join("[REDACTED]");
	}
	return result
		.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{8,}\b/g, "[REDACTED]")
		.replace(/\bgithub_pat_[A-Za-z0-9_]{8,}\b/g, "[REDACTED]")
		.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
		.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED]")
		.replace(/((?:api[_-]?key|token|secret|password)\s*[=:]\s*)[^\s,;]+/gi, "$1[REDACTED]");
}

function isTimeoutError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const record = error as { name?: unknown; code?: unknown };
	return (
		record.name === "TimeoutError" ||
		record.name === "AbortError" ||
		record.code === "ETIMEDOUT" ||
		record.code === "ABORT_ERR"
	);
}

function checkGithub(env: NodeJS.ProcessEnv, now: Date): DetailedIntegrationCheckResult {
	const hasToken = envString(env, "GH_TOKEN").length > 0;
	const home = envString(env, "HOME") || homedir();
	const hosts = path.join(home, ".config", "gh", "hosts.yml");
	const hasHosts = existsSync(hosts);
	const presence = findExecutable("gh", env);
	if (hasToken || hasHosts) {
		return detailed(
			{
				id: "gh",
				label: INTEGRATION_LABELS.gh,
				status: "configured",
				summary: hasToken ? "GH_TOKEN is present in the environment" : "GitHub CLI config is present",
				detail:
					"Local configuration only: this does not prove the token or config is valid or that GitHub is reachable. Use the github skill for gh workflows. Run `gh auth login` if authentication is missing; the optional verification runs `gh auth status` only after confirmation.",
				checkedAt: now.toISOString(),
			},
			evidence(presence, "configured", "configured"),
		);
	}
	return detailed(
		{
			id: "gh",
			label: INTEGRATION_LABELS.gh,
			status: "missing",
			summary: "GitHub CLI authentication was not detected locally",
			detail:
				"Install the GitHub CLI and run `gh auth login`, or export GH_TOKEN in the environment that launches Pi. Credentials are never written by onboarding.",
			checkedAt: now.toISOString(),
		},
		evidence(presence, "missing", "missing"),
	);
}

function checkJira(env: NodeJS.ProcessEnv, now: Date): DetailedIntegrationCheckResult {
	const baseUrl = envString(env, "JIRA_BASE_URL");
	const tokenFile = envString(env, "JIRA_TOKEN_FILE") || JIRA_DEFAULT_TOKEN_FILE;
	const parsedBase = parseJiraHttpsBaseUrl(baseUrl);
	const urlValid = parsedBase !== null;
	const tokenOk = nonEmptyFile(tokenFile);
	if (urlValid && tokenOk) {
		return detailed(
			{
				id: "jira",
				label: INTEGRATION_LABELS.jira,
				status: "configured",
				summary: "JIRA_BASE_URL (HTTPS) and a non-empty token file are present",
				detail: `Local configuration only: token file existence does not verify authentication or connectivity. Destination origin: ${parsedBase.origin}. Restart Pi after changing environment variables, then use the consent-gated connection check or run the jira_check_auth tool. The token file contents are never read or printed by local checks.`,
				checkedAt: now.toISOString(),
			},
			evidence("unknown", "configured", "configured"),
		);
	}
	const problems: string[] = [];
	if (!baseUrl) problems.push("JIRA_BASE_URL is not set");
	else if (!urlValid) {
		problems.push(
			"JIRA_BASE_URL must be an https base URL without credentials, query, or fragment",
		);
	}
	if (!tokenOk) problems.push(`token file (${tokenFile}) is missing or empty`);
	const configuration: IntegrationConfiguration =
		baseUrl && !urlValid ? "invalid" : urlValid || tokenOk ? "partial" : "missing";
	return detailed(
		{
			id: "jira",
			label: INTEGRATION_LABELS.jira,
			status: urlValid || tokenOk || Boolean(baseUrl) ? "warning" : "missing",
			summary: problems.join("; "),
			detail:
				'Set JIRA_BASE_URL to an https URL (http is refused) and JIRA_TOKEN_FILE (default /run/secrets/jira_token) in the environment that launches Pi, chmod 600 the single-line PAT file, then restart Pi. Use the consent-gated connection check or the jira_check_auth tool to verify.',
			checkedAt: now.toISOString(),
		},
		evidence("unknown", configuration, tokenOk ? "configured" : "missing"),
	);
}

function checkBrave(env: NodeJS.ProcessEnv, now: Date): DetailedIntegrationCheckResult {
	const key = envString(env, "BRAVE_API_KEY");
	if (key && /\s/.test(key)) {
		return detailed(
			{
				id: "brave",
				label: INTEGRATION_LABELS.brave,
				status: "warning",
				summary: "BRAVE_API_KEY is set but contains whitespace",
				detail:
					"The web-search extension rejects keys containing whitespace. Set a clean BRAVE_API_KEY in the environment that launches Pi and restart Pi.",
				checkedAt: now.toISOString(),
			},
			evidence("unknown", "invalid", "invalid"),
		);
	}
	if (key) {
		return detailed(
			{
				id: "brave",
				label: INTEGRATION_LABELS.brave,
				status: "configured",
				summary: "BRAVE_API_KEY is present in the environment",
				detail:
					"Local configuration only: an environment variable does not prove connectivity or a valid subscription. web_search uses this key; web_fetch works without a key. The optional verification makes one Brave request only after confirmation and never prints the key.",
				checkedAt: now.toISOString(),
			},
			evidence("unknown", "configured", "configured"),
		);
	}
	return detailed(
		{
			id: "brave",
			label: INTEGRATION_LABELS.brave,
			status: "missing",
			summary: "BRAVE_API_KEY is not set",
			detail:
				"Set BRAVE_API_KEY in the environment that launches Pi, then restart Pi. Secrets stay out of repository settings and onboarding progress.",
			checkedAt: now.toISOString(),
		},
		evidence("unknown", "missing", "missing"),
	);
}

function checkMcp(
	options: IntegrationCheckOptions,
	now: Date,
): DetailedIntegrationCheckResult {
	const env = options.env ?? process.env;
	const files: string[] = [path.join(path.resolve(options.agentDir), "mcp.json")];
	if (options.trusted) {
		files.push(path.join(path.resolve(options.cwd), ".pi", "mcp.json"));
	}
	let enabledCount = 0;
	const problems: string[] = [];
	for (const file of files) {
		if (!existsSync(file)) continue;
		try {
			const snapshot = readJsonObjectSnapshot(file, path.dirname(file));
			if (!snapshot.exists) continue;
			const servers = snapshot.value.mcpServers;
			if (servers === undefined) continue;
			if (servers === null || typeof servers !== "object" || Array.isArray(servers)) {
				problems.push(`${file}: mcpServers must be an object`);
				continue;
			}
			for (const config of Object.values(servers as Record<string, unknown>)) {
				if (
					config &&
					typeof config === "object" &&
					!Array.isArray(config) &&
					(config as Record<string, unknown>).enabled !== false
				) {
					enabledCount += 1;
				}
			}
		} catch (error) {
			problems.push(`${file}: ${diagnosticCategory(error)}`);
		}
	}
	const presence = findExecutable("pi", env);
	if (problems.length > 0) {
		return detailed(
			{
				id: "mcp",
				label: INTEGRATION_LABELS.mcp,
				status: "warning",
				summary: problems.join("; "),
				detail:
					"Repair mcp.json and use `pi mcp list` or `/mcp` to inspect servers. Project mcp.json is only read in trusted projects. Server connectivity is not verified by local checks.",
				checkedAt: now.toISOString(),
			},
			evidence(presence, enabledCount > 0 ? "partial" : "invalid", "unknown"),
		);
	}
	if (enabledCount > 0) {
		return detailed(
			{
				id: "mcp",
				label: INTEGRATION_LABELS.mcp,
				status: "configured",
				summary: `${enabledCount} enabled MCP server${enabledCount === 1 ? "" : "s"} configured`,
				detail:
					"Local configuration only: enabled entries do not prove servers are reachable or authenticated. Use `/mcp` to enable/disable servers and change exposure. The optional check runs `pi mcp list --json` only after confirmation because it connects servers.",
				checkedAt: now.toISOString(),
			},
			evidence(presence, "configured", "unknown"),
		);
	}
	return detailed(
		{
			id: "mcp",
			label: INTEGRATION_LABELS.mcp,
			status: "missing",
			summary: "No MCP servers are configured (bundled servers start disabled)",
			detail:
				"Use `/mcp` to toggle bundled servers for a session, or add a server with `pi mcp add ...` (user-level) or `pi mcp add -l ...` (trusted project).",
			checkedAt: now.toISOString(),
		},
		evidence(presence, "missing", "unknown"),
	);
}

function checkDocker(env: NodeJS.ProcessEnv, now: Date): DetailedIntegrationCheckResult {
	const presence = findExecutable("docker", env);
	const dockerHost = envString(env, "DOCKER_HOST");
	if (dockerHost) {
		return detailed(
			{
				id: "docker",
				label: INTEGRATION_LABELS.docker,
				status: "configured",
				summary: "DOCKER_HOST is set in the environment",
				detail:
					"Local configuration only: DOCKER_HOST does not prove the daemon is reachable. The bundled docker MCP server can be enabled from /mcp. The optional CLI check runs `docker --version` only after confirmation.",
				checkedAt: now.toISOString(),
			},
			evidence(presence, "configured", "not-applicable"),
		);
	}
	const socket = "/var/run/docker.sock";
	if (existsSync(socket)) {
		try {
			const stat = statSync(socket);
			if (stat.isSocket()) {
				return detailed(
					{
						id: "docker",
						label: INTEGRATION_LABELS.docker,
						status: "configured",
						summary: "Docker socket /var/run/docker.sock is present",
						detail:
							"Local configuration only: a socket file does not prove daemon connectivity. Enable the bundled docker MCP server from /mcp or use the devcontainer tooling. The optional check runs `docker --version` only after confirmation.",
						checkedAt: now.toISOString(),
					},
					evidence(presence, "configured", "not-applicable"),
				);
			}
		} catch {
			// fall through to missing
		}
	}
	return detailed(
		{
			id: "docker",
			label: INTEGRATION_LABELS.docker,
			status: "missing",
			summary: "Docker socket or DOCKER_HOST was not detected",
			detail:
				"Start Docker (or set DOCKER_HOST) to use container tools. Hosts without Docker can still use remote devcontainers or plain checkouts.",
			checkedAt: now.toISOString(),
		},
		evidence(presence, "missing", "not-applicable"),
	);
}

function checkDevcontainers(cwd: string, env: NodeJS.ProcessEnv, now: Date): DetailedIntegrationCheckResult {
	const presence = findExecutable("devcontainer", env);
	const candidates = [
		path.join(path.resolve(cwd), ".devcontainer", "devcontainer.json"),
		path.join(path.resolve(cwd), ".devcontainer.json"),
	];
	const found = candidates.find((file) => existsSync(file));
	if (found) {
		return detailed(
			{
				id: "devcontainers",
				label: INTEGRATION_LABELS.devcontainers,
				status: "configured",
				summary: `Devcontainer config present (${path.relative(cwd, found) || found})`,
				detail:
					"Local configuration only: config presence does not prove the devcontainer CLI or runtime works. Use `bin/devc` / the devcontainer skill for this checkout. The optional CLI check runs `devcontainer --version` only after confirmation.",
				checkedAt: now.toISOString(),
			},
			evidence(presence, "configured", "not-applicable"),
		);
	}
	return detailed(
		{
			id: "devcontainers",
			label: INTEGRATION_LABELS.devcontainers,
			status: "missing",
			summary: "No .devcontainer/devcontainer.json found in this working directory",
			detail:
				"Add `.devcontainer/devcontainer.json` or use the devcontainer skill to scaffold one; `bin/devc` works in this repository.",
			checkedAt: now.toISOString(),
		},
		evidence(presence, "missing", "not-applicable"),
	);
}

export function checkIntegrationLocally(
	id: IntegrationId,
	options: IntegrationCheckOptions,
): DetailedIntegrationCheckResult {
	const now = options.now ?? new Date();
	const env = options.env ?? process.env;
	switch (id) {
		case "gh":
			return checkGithub(env, now);
		case "jira":
			return checkJira(env, now);
		case "brave":
			return checkBrave(env, now);
		case "mcp":
			return checkMcp(options, now);
		case "docker":
			return checkDocker(env, now);
		case "devcontainers":
			return checkDevcontainers(options.cwd, env, now);
	}
}

export function checkIntegrationsLocally(
	options: IntegrationCheckOptions,
): Record<string, DetailedIntegrationCheckResult> {
	const result: Record<string, DetailedIntegrationCheckResult> = {};
	for (const id of INTEGRATION_IDS) {
		result[id] = checkIntegrationLocally(id, options);
	}
	return result;
}

export function formatIntegrationGuide(id: IntegrationId): string {
	switch (id) {
		case "gh":
			return [
				"GitHub CLI setup:",
				"- Install gh and run `gh auth login` interactively, or export GH_TOKEN before launching Pi.",
				"- Keep tokens outside repository files and onboarding progress.",
				"- Use the github skill for issues, PRs, CI runs, and releases.",
			].join("\n");
		case "jira":
			return [
				"Jira setup (HTTPS required; requires restart):",
				'- export JIRA_BASE_URL="https://jira.example.com"',
				"  HTTPS is required; http URLs, embedded credentials, queries and fragments are refused before any PAT is read or sent.",
				'- export JIRA_TOKEN_FILE="$HOME/.config/jira/token"',
				"- Save a single-line PAT in that file with chmod 600; the default token path is /run/secrets/jira_token.",
				"- After restarting Pi, verify with /onboarding integrations (consent-gated connection check) or the jira_check_auth tool.",
			].join("\n");
		case "brave":
			return [
				"Brave web search setup:",
				"- export BRAVE_API_KEY=... in the environment that launches Pi, then restart Pi.",
				"- web_search uses Brave; web_fetch works without a key.",
				"- Do not put the key in settings.json or repository files.",
			].join("\n");
		case "mcp":
			return [
				"MCP setup:",
				"- Inside Pi, /mcp lists configured servers and lets you toggle bundled servers or change exposure.",
				"- Add a server with `pi mcp add <name> -- <command> [args...]` or `pi mcp add <name> --url <url>`.",
				"- Use `pi mcp add -l ...` for a trusted project-local server; project config is ignored when untrusted.",
				"- Run /reload after editing mcp.json outside the session.",
			].join("\n");
		case "docker":
			return [
				"Docker setup:",
				"- Start Docker so /var/run/docker.sock is available, or set DOCKER_HOST.",
				"- Enable the bundled docker MCP server from /mcp when needed.",
				"- The devcontainer workflow uses Docker; see the devcontainer skill and bin/devc.",
			].join("\n");
		case "devcontainers":
			return [
				"Devcontainer setup:",
				"- Add .devcontainer/devcontainer.json (or use the devcontainer skill to scaffold one).",
				"- In this repository, `bin/devc` manages the container workflow and `bin/pi-agent-dir` isolates the agent dir.",
				"- Keep credentials in the launch environment, never in committed config.",
			].join("\n");
	}
}

function boundedStatus(result: IntegrationExecResult): string {
	if (result.truncated) return "output truncated";
	if (result.killed) return "timed out";
	return typeof result.code === "number" ? `exit code ${result.code}` : "no exit code";
}

async function confirmNetworkAction(
	ctx: ExtensionContext,
	title: string,
	message: string,
): Promise<boolean> {
	if (ctx.mode !== "tui" || typeof ctx.ui?.confirm !== "function") return false;
	try {
		return await ctx.ui.confirm(title, message, { blockedKind: "permission" });
	} catch {
		return false;
	}
}

export interface IntegrationFlowOptions extends IntegrationCheckOptions {
	ctx: ExtensionContext;
	pi?: ExtensionAPI;
	fetchImpl?: typeof fetch;
	execImpl?: IntegrationExec;
	/** Override the per-probe timeout (milliseconds). */
	probeTimeoutMs?: number;
}

function defaultExec(pi: ExtensionAPI | undefined): IntegrationExec | undefined {
	if (!pi || typeof pi.exec !== "function") return undefined;
	return (command, args, options) => pi.exec(command, args, options);
}

function safeNotify(
	ctx: ExtensionContext,
	message: string,
	type: "info" | "warning" | "error",
	secrets: readonly string[],
): void {
	try {
		ctx.ui.notify(redactSecrets(message, secrets), type);
	} catch {
		// UI notification failures must not abort the checklist.
	}
}

type ExecOutcome =
	| { kind: "result"; result: IntegrationExecResult }
	| { kind: "timeout" }
	| { kind: "error"; error: unknown };

async function runBoundedExec(
	exec: IntegrationExec,
	command: string,
	args: string[],
	timeoutMs: number,
): Promise<ExecOutcome> {
	const execPromise = Promise.resolve().then(() => exec(command, args, { timeout: timeoutMs }));
	execPromise.catch(() => {});
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeoutPromise = new Promise<ExecOutcome>((resolve) => {
		timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
	});
	const outcome = await Promise.race<ExecOutcome>([
		execPromise.then(
			(result): ExecOutcome => ({ kind: "result", result: result ?? {} }),
			(error): ExecOutcome => ({ kind: "error", error }),
		),
		timeoutPromise,
	]);
	if (timer) clearTimeout(timer);
	if (outcome.kind === "result" && outcome.result.killed === true) return { kind: "timeout" };
	return outcome;
}

async function fetchWithTimeout(
	fetchImpl: typeof fetch,
	url: string,
	init: RequestInit,
	timeoutMs: number,
): Promise<Response> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let timedOut = false;
	const timeoutPromise = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			timedOut = true;
			controller.abort();
			reject(new ProbeTimeoutError(`Request timed out after ${timeoutMs}ms`));
		}, timeoutMs);
	});
	const fetchPromise = Promise.resolve().then(() =>
		fetchImpl(url, { ...init, signal: controller.signal }),
	);
	fetchPromise.catch(() => {});
	try {
		return await Promise.race([fetchPromise, timeoutPromise]);
	} catch (error) {
		if (timedOut || isTimeoutError(error)) {
			throw new ProbeTimeoutError(`Request timed out after ${timeoutMs}ms`);
		}
		throw error;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function patchResult(
	base: DetailedIntegrationCheckResult,
	patch: Partial<Omit<DetailedIntegrationCheckResult, "id" | "label" | "evidence">> & {
		evidence?: Partial<IntegrationEvidence>;
	},
	secrets: readonly string[],
): DetailedIntegrationCheckResult {
	const fallbackEvidence: IntegrationEvidence = {
		presence: "unknown",
		configuration: "unknown" as IntegrationConfiguration,
		authentication: "unknown",
		verification: "unverified",
	};
	const baseEvidence = base.evidence ?? fallbackEvidence;
	const next: DetailedIntegrationCheckResult = {
		...base,
		...patch,
		evidence: { ...baseEvidence, ...(patch.evidence ?? {}) },
	};
	next.summary = redactSecrets(next.summary, secrets);
	next.detail = redactSecrets(next.detail, secrets);
	return next;
}

export async function runIntegrationFlow(
	id: IntegrationId,
	options: IntegrationFlowOptions,
): Promise<DetailedIntegrationCheckResult> {
	const { ctx } = options;
	const env = options.env ?? process.env;
	const nowFn = () => options.now ?? new Date();
	const baseSecrets = collectSecretValues(env);
	let current = checkIntegrationLocally(id, {
		...options,
		env,
		now: nowFn(),
	});
	const canPrompt = ctx.mode === "tui" && typeof ctx.ui?.select === "function";
	if (!canPrompt) return current;

	const actionLabel: Record<IntegrationId, string | null> = {
		gh: "Verify GitHub login (network check; asks first)",
		jira: "Verify Jira connection (network request; asks first)",
		brave: "Verify Brave key (network request; asks first)",
		mcp: "Check configured MCP servers (connects servers; asks first)",
		docker: "Check Docker CLI (local command; asks first)",
		devcontainers: "Check devcontainer CLI (local command; asks first)",
	};
	const defaultTimeouts: Record<IntegrationId, number> = {
		gh: 5_000,
		jira: 10_000,
		brave: 10_000,
		mcp: 20_000,
		docker: 5_000,
		devcontainers: 5_000,
	};
	const timeoutFor = (integrationId: IntegrationId): number =>
		options.probeTimeoutMs ?? defaultTimeouts[integrationId];

	while (true) {
		const choices = ["Run local check", "Show setup guidance"];
		if (actionLabel[id]) choices.push(actionLabel[id]!);
		choices.push("Done");
		const choice = await ctx.ui.select(`Integration: ${INTEGRATION_LABELS[id]}`, choices, {
			blockedKind: "question",
		});
		if (!choice || choice === "Done") break;
		if (choice === "Run local check") {
			current = checkIntegrationLocally(id, { ...options, env, now: nowFn() });
			safeNotify(
				ctx,
				`${current.label}: ${current.status} — ${current.summary}`,
				current.status === "configured" ? "info" : "warning",
				baseSecrets,
			);
			continue;
		}
		if (choice === "Show setup guidance") {
			safeNotify(ctx, formatIntegrationGuide(id), "info", baseSecrets);
			continue;
		}
		if (choice !== actionLabel[id]) continue;

		const timeoutMs = timeoutFor(id);

		if (id === "gh") {
			const confirmed = await confirmNetworkAction(
				ctx,
				"Allow GitHub authentication check?",
				"This runs `gh auth status`, which may contact GitHub. It never prints or stores tokens or command output.",
			);
			if (!confirmed) {
				current = patchResult(
					current,
					{
						status: "skipped",
						summary: "GitHub network check skipped",
						detail: "No network request or command was made. Re-run the check when you want to verify authentication.",
						checkedAt: nowFn().toISOString(),
						evidence: { verification: "skipped" },
					},
					baseSecrets,
				);
				safeNotify(ctx, "Skipped GitHub network check; no network request was made.", "info", baseSecrets);
				continue;
			}
			const exec = options.execImpl ?? defaultExec(options.pi);
			if (!exec) {
				current = patchResult(
					current,
					{
						status: "warning",
						summary: "No command runner is available for the GitHub check",
						detail: "Run `gh auth status` manually in a terminal to verify GitHub CLI authentication.",
						checkedAt: nowFn().toISOString(),
						evidence: { verification: "failed" },
					},
					baseSecrets,
				);
				safeNotify(ctx, current.summary, "warning", baseSecrets);
				continue;
			}
			const outcome = await runBoundedExec(exec, "gh", ["auth", "status"], timeoutMs);
			if (outcome.kind === "timeout") {
				current = patchResult(
					current,
					{
						status: "warning",
						summary: `GitHub CLI authentication check timed out after ${timeoutMs}ms`,
						detail: "Check network or VPN connectivity, then retry or run `gh auth status` manually. No command output was printed.",
						checkedAt: nowFn().toISOString(),
						evidence: { verification: "failed" },
					},
					baseSecrets,
				);
			} else if (outcome.kind === "error") {
				const safeError = redactSecrets(errorMessage(outcome.error), baseSecrets);
				current = patchResult(
					current,
					{
						status: "warning",
						summary: "GitHub CLI authentication check could not run",
						detail: `Install GitHub CLI (\`gh\`) and ensure it is on PATH, then retry or run \`gh auth status\` manually. ${safeError}`,
						checkedAt: nowFn().toISOString(),
						evidence: { verification: "failed" },
					},
					baseSecrets,
				);
			} else if (outcome.result.code === 0) {
				current = patchResult(
					current,
					{
						status: "configured",
						summary: "GitHub CLI authentication check passed",
						detail:
							"GitHub CLI accepted the consent-gated `gh auth status` check. No token or command output was printed or stored.",
						checkedAt: nowFn().toISOString(),
						evidence: { configuration: "configured", authentication: "configured", verification: "verified" },
					},
					baseSecrets,
				);
			} else {
				current = patchResult(
					current,
					{
						status: "warning",
						summary: `GitHub CLI authentication check did not pass (${boundedStatus(outcome.result)})`,
						detail:
							"Run `gh auth login` or set GH_TOKEN in the launch environment if authentication is missing, then retry. No command output was printed.",
						checkedAt: nowFn().toISOString(),
						evidence: {
							configuration: "configured",
							authentication: "invalid",
							verification: "failed",
						},
					},
					baseSecrets,
				);
			}
			safeNotify(ctx, `${current.label}: ${current.summary}`, current.status === "configured" ? "info" : "warning", baseSecrets);
			continue;
		}

		if (id === "brave") {
			const key = envString(env, "BRAVE_API_KEY");
			if (!key || /\s/.test(key)) {
				safeNotify(
					ctx,
					"BRAVE_API_KEY is missing or invalid; no network request was made. Set a clean BRAVE_API_KEY in the environment that launches Pi, then retry.",
					"warning",
					baseSecrets,
				);
				continue;
			}
			const confirmed = await confirmNetworkAction(
				ctx,
				"Allow Brave network verification?",
				"This sends one test query to Brave Search using BRAVE_API_KEY. Only the HTTP status is reported; the key is never printed or stored.",
			);
			if (!confirmed) {
				current = patchResult(
					current,
					{
						status: "skipped",
						summary: "Brave network check skipped",
						detail: "No network request was made. Re-run the check when you want to verify the key.",
						checkedAt: nowFn().toISOString(),
						evidence: { verification: "skipped" },
					},
					baseSecrets,
				);
				safeNotify(ctx, "Skipped Brave network check; no network request was made.", "info", baseSecrets);
				continue;
			}
			const fetchImpl = options.fetchImpl ?? globalThis.fetch;
			if (typeof fetchImpl !== "function") {
				current = patchResult(
					current,
					{
						status: "warning",
						summary: "Fetch is not available for the Brave check",
						detail: "Verify Brave search from a Pi session with `web_search`, or check network access and retry.",
						checkedAt: nowFn().toISOString(),
						evidence: { verification: "failed" },
					},
					baseSecrets,
				);
				safeNotify(ctx, current.summary, "warning", baseSecrets);
				continue;
			}
			try {
				const url = "https://api.search.brave.com/res/v1/web/search?q=pi&count=1";
				const response = await fetchWithTimeout(
					fetchImpl,
					url,
					{
						method: "GET",
						headers: { Accept: "application/json", "X-Subscription-Token": key },
						redirect: "error",
					},
					timeoutMs,
				);
				void response.body?.cancel().catch(() => {});
				if (response.ok) {
					current = patchResult(
						current,
						{
							status: "configured",
							summary: "Brave API key check passed",
							detail:
								"Brave Search accepted a single test request using BRAVE_API_KEY. The key was never printed or stored.",
							checkedAt: nowFn().toISOString(),
							evidence: { authentication: "configured", verification: "verified" },
						},
						baseSecrets,
					);
				} else if (response.status === 401 || response.status === 403) {
					current = patchResult(
						current,
						{
							status: "warning",
							summary: `Brave authentication failed (HTTP ${response.status})`,
							detail:
								"Update BRAVE_API_KEY in the launch environment (the key was rejected), then retry. No key was printed or stored.",
							checkedAt: nowFn().toISOString(),
							evidence: { authentication: "invalid", verification: "failed" },
						},
						baseSecrets,
					);
				} else {
					current = patchResult(
						current,
						{
							status: "warning",
							summary: `Brave API check returned HTTP ${response.status}`,
							detail: "Check Brave subscription/quota and network access, then retry. The key is never shown.",
							checkedAt: nowFn().toISOString(),
							evidence: { verification: "failed" },
						},
						baseSecrets,
					);
				}
			} catch (error) {
				if (error instanceof ProbeTimeoutError || isTimeoutError(error)) {
					current = patchResult(
						current,
						{
							status: "warning",
							summary: `Brave network check timed out after ${timeoutMs}ms`,
							detail: "Check network access or proxy settings, then retry. No key was written to logs.",
							checkedAt: nowFn().toISOString(),
							evidence: { verification: "failed" },
						},
						baseSecrets,
					);
				} else {
					const safeError = redactSecrets(errorMessage(error), baseSecrets);
					current = patchResult(
						current,
						{
							status: "warning",
							summary: "Brave check could not complete",
							detail: `Check network access and BRAVE_API_KEY, then retry. ${safeError}`,
							checkedAt: nowFn().toISOString(),
							evidence: { verification: "failed" },
						},
						baseSecrets,
					);
				}
			}
			safeNotify(ctx, `${current.label}: ${current.summary}`, current.status === "configured" ? "info" : "warning", baseSecrets);
			continue;
		}

		if (id === "jira") {
			const local = checkIntegrationLocally("jira", { ...options, env, now: nowFn() });
			if (local.status !== "configured") {
				safeNotify(
					ctx,
					`Jira is not configured for a connection check: ${local.summary}. Fix JIRA_BASE_URL and the token file first; no network request was made.`,
					"warning",
					baseSecrets,
				);
				continue;
			}
			const baseUrl = envString(env, "JIRA_BASE_URL");
			const parsedBase = parseJiraHttpsBaseUrl(baseUrl);
			let endpoint: URL;
			if (!parsedBase) {
				safeNotify(
					ctx,
					"JIRA_BASE_URL must be an https base URL without credentials, query, or fragment; no token was read and no network request was made.",
					"warning",
					baseSecrets,
				);
				continue;
			}
			try {
				endpoint = new URL(
					"rest/api/3/myself",
					parsedBase.href.endsWith("/") ? parsedBase.href : `${parsedBase.href}/`,
				);
				if (endpoint.protocol !== "https:" || endpoint.origin !== parsedBase.origin) {
					throw new Error("Jira endpoint origin changed");
				}
			} catch {
				safeNotify(
					ctx,
					"JIRA_BASE_URL could not be resolved to the configured HTTPS origin; no token was read and no network request was made.",
					"warning",
					baseSecrets,
				);
				continue;
			}
			const jiraOrigin = parsedBase.origin;
			const confirmed = await confirmNetworkAction(
				ctx,
				`Allow Jira connection check to ${jiraOrigin}?`,
				`This sends one authenticated GET to ${jiraOrigin} (Jira REST API) using the existing token file. Only the HTTP status is reported; the token is never printed or stored.`,
			);
			if (!confirmed) {
				current = patchResult(
					current,
					{
						status: "skipped",
						summary: "Jira connection check skipped",
						detail: "No network request was made. Re-run the check when you want to verify Jira connectivity.",
						checkedAt: nowFn().toISOString(),
						evidence: { verification: "skipped" },
					},
					baseSecrets,
				);
				safeNotify(ctx, "Skipped Jira connection check; no network request was made.", "info", baseSecrets);
				continue;
			}
			const tokenFile = envString(env, "JIRA_TOKEN_FILE") || JIRA_DEFAULT_TOKEN_FILE;
			let token = "";
			try {
				token = (await readFile(tokenFile, "utf8")).trim();
				if (!token || /\s|[\x00-\x1f\x7f]/.test(token)) {
					throw new Error("token file is empty or contains whitespace/control characters");
				}
			} catch (error) {
				const jiraSecrets = collectSecretValues(env, [token]);
				const safeError = redactSecrets(errorMessage(error), jiraSecrets);
				current = patchResult(
					current,
					{
						status: "warning",
						summary: "Jira token file could not be used",
						detail: `Save a single-line PAT in the configured token file with chmod 600, then retry. ${safeError}`,
						checkedAt: nowFn().toISOString(),
						evidence: { authentication: "invalid", verification: "failed" },
					},
					jiraSecrets,
				);
				safeNotify(ctx, `${current.label}: ${current.summary}`, "warning", jiraSecrets);
				continue;
			}
			const jiraSecrets = collectSecretValues(env, [token]);
			const fetchImpl = options.fetchImpl ?? globalThis.fetch;
			if (typeof fetchImpl !== "function") {
				current = patchResult(
					current,
					{
						status: "warning",
						summary: "Fetch is not available for the Jira check",
						detail: "Inside Pi, run the jira_check_auth tool to verify connectivity instead.",
						checkedAt: nowFn().toISOString(),
						evidence: { verification: "failed" },
					},
					jiraSecrets,
				);
				safeNotify(ctx, current.summary, "warning", jiraSecrets);
				continue;
			}
			try {
				const response = await fetchWithTimeout(
					fetchImpl,
					endpoint.toString(),
					{
						method: "GET",
						headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
						redirect: "error",
					},
					timeoutMs,
				);
				void response.body?.cancel().catch(() => {});
				if (response.ok) {
					current = patchResult(
						current,
						{
							status: "configured",
							summary: "Jira connectivity and authentication check passed",
							detail:
								"Jira accepted the consent-gated authenticated request. The token was never printed or stored.",
							checkedAt: nowFn().toISOString(),
							evidence: { configuration: "configured", authentication: "configured", verification: "verified" },
						},
						jiraSecrets,
					);
				} else if (response.status === 401 || response.status === 403) {
					current = patchResult(
						current,
						{
							status: "warning",
							summary: `Jira authentication failed (HTTP ${response.status})`,
							detail:
								"Verify the token file contains a valid, unexpired PAT with permissions (chmod 600), then retry or run jira_check_auth inside Pi. The token was not printed.",
							checkedAt: nowFn().toISOString(),
							evidence: { authentication: "invalid", verification: "failed" },
						},
						jiraSecrets,
					);
				} else {
					current = patchResult(
						current,
						{
							status: "warning",
							summary: `Jira connection check returned HTTP ${response.status}`,
							detail:
								"Check JIRA_BASE_URL, VPN/network access, and possible SSO redirects, then retry. The token was not printed.",
							checkedAt: nowFn().toISOString(),
							evidence: { verification: "failed" },
						},
						jiraSecrets,
					);
				}
			} catch (error) {
				if (error instanceof ProbeTimeoutError || isTimeoutError(error)) {
					current = patchResult(
						current,
						{
							status: "warning",
							summary: `Jira connection check timed out after ${timeoutMs}ms`,
							detail: "Check network/VPN and JIRA_BASE_URL, then retry. No token was printed.",
							checkedAt: nowFn().toISOString(),
							evidence: { verification: "failed" },
						},
						jiraSecrets,
					);
				} else {
					const safeError = redactSecrets(errorMessage(error), jiraSecrets);
					current = patchResult(
						current,
						{
							status: "warning",
							summary: "Jira connection check could not complete",
							detail: `Check network/VPN and JIRA_BASE_URL, then retry. ${safeError}`,
							checkedAt: nowFn().toISOString(),
							evidence: { verification: "failed" },
						},
						jiraSecrets,
					);
				}
			}
			safeNotify(ctx, `${current.label}: ${current.summary}`, current.status === "configured" ? "info" : "warning", jiraSecrets);
			continue;
		}

		if (id === "mcp") {
			const confirmed = await confirmNetworkAction(
				ctx,
				"Allow MCP server connection check?",
				"This runs `pi mcp list --json`, which connects configured MCP servers and may use the network. No server output is printed or stored.",
			);
			if (!confirmed) {
				current = patchResult(
					current,
					{
						status: "skipped",
						summary: "MCP connection check skipped",
						detail: "No servers were contacted. Re-run the check when you want to verify connectivity.",
						checkedAt: nowFn().toISOString(),
						evidence: { verification: "skipped" },
					},
					baseSecrets,
				);
				safeNotify(ctx, "Skipped MCP check; no servers were contacted.", "info", baseSecrets);
				continue;
			}
			const exec = options.execImpl ?? defaultExec(options.pi);
			if (!exec) {
				current = patchResult(
					current,
					{
						status: "warning",
						summary: "No command runner is available for the MCP check",
						detail: "Inspect servers with `/mcp` or `pi mcp list`; no servers were contacted by onboarding.",
						checkedAt: nowFn().toISOString(),
						evidence: { verification: "failed" },
					},
					baseSecrets,
				);
				safeNotify(ctx, current.summary, "warning", baseSecrets);
				continue;
			}
			const outcome = await runBoundedExec(exec, "pi", ["mcp", "list", "--json"], timeoutMs);
			if (outcome.kind === "timeout") {
				current = patchResult(
					current,
					{
						status: "warning",
						summary: `MCP server check timed out after ${timeoutMs}ms`,
						detail: "Servers may be unreachable; inspect with `/mcp` or `pi mcp list`, then retry. No server output was printed.",
						checkedAt: nowFn().toISOString(),
						evidence: { verification: "failed" },
					},
					baseSecrets,
				);
			} else if (outcome.kind === "error") {
				const safeError = redactSecrets(errorMessage(outcome.error), baseSecrets);
				current = patchResult(
					current,
					{
						status: "warning",
						summary: "MCP server check could not run",
						detail: `Inspect servers with \`/mcp\` or \`pi mcp list\` and ensure the Pi CLI is on PATH, then retry. ${safeError}`,
						checkedAt: nowFn().toISOString(),
						evidence: { verification: "failed" },
					},
					baseSecrets,
				);
			} else if (outcome.result.code === 0) {
				current = patchResult(
					current,
					{
						status: "configured",
						summary: "MCP server check passed",
						detail:
							"Pi connected to the configured MCP servers during the consent-gated check. No server output was printed or stored.",
						checkedAt: nowFn().toISOString(),
						evidence: { verification: "verified" },
					},
					baseSecrets,
				);
			} else {
				current = patchResult(
					current,
					{
						status: "warning",
						summary: `MCP server check reported a problem (${boundedStatus(outcome.result)})`,
						detail: "Inspect servers with `/mcp` or `pi mcp list`, fix reported servers, then retry. No server output is echoed here.",
						checkedAt: nowFn().toISOString(),
						evidence: { verification: "failed" },
					},
					baseSecrets,
				);
			}
			safeNotify(ctx, `${current.label}: ${current.summary}`, current.status === "configured" ? "info" : "warning", baseSecrets);
			continue;
		}

		if (id === "docker" || id === "devcontainers") {
			const command = id === "docker" ? "docker" : "devcontainer";
			const confirmed = await confirmNetworkAction(
				ctx,
				id === "docker" ? "Run Docker CLI check?" : "Run devcontainer CLI check?",
				`This runs \`${command} --version\` locally (no network request is made by onboarding).`,
			);
			if (!confirmed) {
				current = patchResult(
					current,
					{
						status: "skipped",
						summary: `${INTEGRATION_LABELS[id]} CLI check skipped`,
						detail: "No command was run. Re-run the check when you want to verify the CLI.",
						checkedAt: nowFn().toISOString(),
						evidence: { verification: "skipped" },
					},
					baseSecrets,
				);
				safeNotify(ctx, "Skipped CLI check; no command was run.", "info", baseSecrets);
				continue;
			}
			const exec = options.execImpl ?? defaultExec(options.pi);
			if (!exec) {
				current = patchResult(
					current,
					{
						status: "warning",
						summary: "No command runner is available for this check",
						detail: `Install the ${command} CLI or use the documented in-repo helper, then verify in a terminal.`,
						checkedAt: nowFn().toISOString(),
						evidence: { verification: "failed" },
					},
					baseSecrets,
				);
				safeNotify(ctx, current.summary, "warning", baseSecrets);
				continue;
			}
			const outcome = await runBoundedExec(exec, command, ["--version"], timeoutMs);
			if (outcome.kind === "timeout") {
				current = patchResult(
					current,
					{
						status: "warning",
						summary: `${command} CLI check timed out after ${timeoutMs}ms`,
						detail: `Run \`${command} --version\` manually, check PATH and runtime health, then retry.`,
						checkedAt: nowFn().toISOString(),
						evidence: { verification: "failed" },
					},
					baseSecrets,
				);
			} else if (outcome.kind === "error") {
				const safeError = redactSecrets(errorMessage(outcome.error), baseSecrets);
				current = patchResult(
					current,
					{
						status: "warning",
						summary: `${command} CLI check could not run`,
						detail: `Install the ${command} CLI or use the documented in-repo helper, then retry. ${safeError}`,
						checkedAt: nowFn().toISOString(),
						evidence: { verification: "failed" },
					},
					baseSecrets,
				);
			} else if (outcome.result.code === 0) {
				current = patchResult(
					current,
					{
						status: "configured",
						summary:
							id === "docker"
								? "Docker CLI responded (daemon connectivity not verified)"
								: "devcontainer CLI responded (runtime connectivity not verified)",
						detail:
							"The version command ran successfully during the consent-gated check. Runtime/daemon connectivity is not claimed; use the documented helper or /mcp for actual workflows.",
						checkedAt: nowFn().toISOString(),
						evidence: { verification: "verified" },
					},
					baseSecrets,
				);
			} else {
				current = patchResult(
					current,
					{
						status: "warning",
						summary: `${command} CLI check failed (${boundedStatus(outcome.result)})`,
						detail: "Install the CLI or use the documented in-repo helper if it is unavailable.",
						checkedAt: nowFn().toISOString(),
						evidence: { verification: "failed" },
					},
					baseSecrets,
				);
			}
			safeNotify(ctx, `${current.label}: ${current.summary}`, current.status === "configured" ? "info" : "warning", baseSecrets);
			continue;
		}
	}
	return current;
}

export function formatIntegrationResults(
	results: Record<string, IntegrationCheckResult | DetailedIntegrationCheckResult>,
): string[] {
	const lines: string[] = [];
	for (const id of INTEGRATION_IDS) {
		const result = results[id];
		if (!result) continue;
		lines.push(`${result.label}: ${result.status} — ${result.summary}`);
	}
	return lines;
}
