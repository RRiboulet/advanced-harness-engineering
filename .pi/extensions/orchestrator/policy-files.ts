/**
 * Versioned, human-readable UCE policy files.
 *
 * Global and session files are trusted-user configuration. Repo files are
 * deny-only restrictions, even when the repository is untrusted. This module
 * parses and atomically writes files; the central authorization engine remains
 * the only allow/deny authority. No filesystem or process access occurs at
 * import time.
 */

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync, readFileSync } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";

import { redactSecrets } from "./advisor.ts";
import type { PermissionRule, PolicyFileFailure } from "./authorization.ts";
import { isCanonicalExactId, type CapabilityRegistry, type ExactId } from "./capability-registry.ts";

export const POLICY_FILE_VERSION = 1 as const;
export const POLICY_FILE_BASENAME = "permissions.json";

export type PolicyFileScope = PermissionRule["scope"];

export interface PolicyFileRule {
	id: ExactId;
	effect: "allow" | "deny";
	duration: "once" | "session" | "persistent";
	capabilityId?: ExactId;
	toolId?: ExactId;
	integrationId?: ExactId;
	operation?: ExactId;
	repoId?: ExactId;
	workerId?: ExactId;
	createdBy?: "user";
}

export interface PolicyFileDocument {
	version: typeof POLICY_FILE_VERSION;
	rules: readonly PolicyFileRule[];
}

export interface RepoPolicyContext {
	/** Canonical git common directory, or canonical cwd outside git. */
	id: ExactId;
	/** Main checkout root for git, or canonical cwd outside git. */
	root: string;
	filePath: string;
}

export interface PolicyFileFailureRecord extends PolicyFileFailure {
	filePath: string;
}

export interface PolicySnapshot {
	version: number;
	rules: readonly PermissionRule[];
	warnings: readonly string[];
	failures: readonly PolicyFileFailureRecord[];
	filePaths: readonly string[];
}

export interface PolicyFileLoaderOptions {
	registry: CapabilityRegistry;
	repo: { id: ExactId; filePath: string };
	globalFile?: string;
	sessionFile?: string;
	onWarning?: (message: string) => void;
}

export interface PolicyFileLoader {
	readonly snapshot: PolicySnapshot;
	reload(): PolicySnapshot;
}

function clone<T>(value: T): T {
	return structuredClone(value);
}

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safePath(file: string): string {
	return redactSecrets(path.resolve(file));
}

function canonicalCwd(cwd: string): string {
	return realpathSync(path.resolve(cwd));
}

/** Resolve the shared repo identity without a shell and without import-time work. */
export function resolveRepoPolicyContext(cwd: string): RepoPolicyContext {
	const canonical = canonicalCwd(cwd);
	let common: string;
	try {
		common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
			cwd: canonical,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 2000,
		}).trim();
	} catch (error) {
		const detail = isRecord(error) ? String(error.stderr ?? error.message ?? "") : String(error);
		if (/not a git repository|not a git repo/iu.test(detail)) {
			return {
				id: canonical,
				root: canonical,
				filePath: path.join(canonical, ".pi", POLICY_FILE_BASENAME),
			};
		}
		throw new Error(`Cannot resolve canonical repository policy identity for ${safePath(canonical)}`);
	}
	if (!common || !path.isAbsolute(common)) {
		throw new Error(`Git returned a non-canonical repository policy identity for ${safePath(canonical)}`);
	}
	const commonDir = realpathSync(common);
	const root = path.dirname(commonDir);
	return {
		id: commonDir,
		root,
		filePath: path.join(root, ".pi", POLICY_FILE_BASENAME),
	};
}

export function defaultGlobalPolicyFile(agentDir = process.env.PI_CODING_AGENT_DIR): string {
	return path.join(agentDir || path.join(homedir(), ".pi", "agent"), POLICY_FILE_BASENAME);
}

export function sessionPolicyFile(sessionFile: string): string {
	return `${path.resolve(sessionFile)}.${POLICY_FILE_BASENAME}`;
}

function validateDocumentShape(value: unknown): asserts value is PolicyFileDocument {
	if (!isRecord(value) || value.version !== POLICY_FILE_VERSION || !Array.isArray(value.rules)) {
		throw new Error(`policy document must contain version ${POLICY_FILE_VERSION} and a rules array`);
	}
}

/** Atomic same-directory temp + fsync + rename. The writer is for trusted-user UX, not a model tool. */
export async function writePolicyFileAtomic(file: string, document: PolicyFileDocument): Promise<void> {
	validateDocumentShape(document);
	const target = path.resolve(file);
	const directory = path.dirname(target);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const temporary = path.join(directory, `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`);
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(temporary, "wx", 0o600);
		await handle.writeFile(`${JSON.stringify(document, null, 2)}\n`, "utf8");
		await handle.sync();
		await handle.close();
		handle = undefined;
		await rename(temporary, target);
	} catch (error) {
		await handle?.close().catch(() => undefined);
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
}

interface FileFailureDraft {
	scope: PolicyFileScope;
	filePath: string;
}

interface LoadedFile {
	scope: PolicyFileScope;
	filePath: string;
	signature: string;
	rules: PermissionRule[];
	warnings: string[];
	failures: FileFailureDraft[];
}

const RULE_FIELDS = new Set([
	"id",
	"effect",
	"duration",
	"capabilityId",
	"toolId",
	"integrationId",
	"operation",
	"repoId",
	"workerId",
	"createdBy",
	"trust",
	"trusted",
	"trustedIntegrations",
	"role",
	"mode",
	"worker",
	"capabilities",
	"tools",
	"integrations",
]);
const WIDENING_FIELDS = new Set([
	"trust",
	"trusted",
	"trustedIntegrations",
	"role",
	"mode",
	"worker",
	"capabilities",
	"tools",
	"integrations",
]);

class VersionedPolicyFileLoader implements PolicyFileLoader {
	private readonly options: PolicyFileLoaderOptions;
	private current: PolicySnapshot = { version: 0, rules: [], warnings: [], failures: [], filePaths: [] };
	private lastSignature: string | null = null;
	private lastWarnings = new Set<string>();

	constructor(options: PolicyFileLoaderOptions) {
		if (!isCanonicalExactId(options.repo.id)) throw new Error("repo policy identity must be a canonical exact ID");
		this.options = options;
	}

	get snapshot(): PolicySnapshot {
		return clone(this.current);
	}

	private failure(scope: PolicyFileScope, filePath: string): FileFailureDraft {
		return { scope, filePath };
	}

	private materializeFailure(draft: FileFailureDraft): PolicyFileFailureRecord {
		const key = digest(`${draft.scope}\0${draft.filePath}`);
		return {
			ruleId: `policy-file:${draft.scope}:${key}`,
			code: "policy-invalid",
			source: "permission",
			decidedBy: draft.scope,
			retryable: false,
			remedy: `Repair or remove the unreadable/malformed ${draft.scope} policy file ${safePath(draft.filePath)} and reload valid policy version ${Math.max(1, this.current.version)}; capability execution remains closed until then.`,
			equivalenceKey: `policy-file:${draft.scope}:${key}`,
			filePath: draft.filePath,
		};
	}

	private warning(scope: PolicyFileScope, filePath: string, index: number | null, reason: string): string {
		const rule = index === null ? "document" : `rule ${index + 1}`;
		return `${scope} policy ${safePath(filePath)} ${rule} ignored: ${redactSecrets(reason)}. Use reviewed canonical exact IDs and deny-only repo restrictions.`;
	}

	private validRegisteredId(
		value: unknown,
		kind: "capabilityId" | "toolId" | "integrationId" | "operation" | "repoId" | "workerId",
	): value is ExactId {
		if (!isCanonicalExactId(value)) return false;
		if (kind === "capabilityId") return this.options.registry.getCapability(value) !== undefined;
		if (kind === "toolId") return this.options.registry.getTool(value) !== undefined;
		if (kind === "integrationId") return this.options.registry.getIntegration(value) !== undefined;
		if (kind === "operation") return this.options.registry.classificationsFor(value).length > 0;
		if (kind === "repoId") {
			return value === this.options.repo.id || this.options.registry.getRepo(value) !== undefined;
		}
		return true;
	}

	private standingSensitiveAllow(rule: Record<string, unknown>): boolean {
		const descriptors = [
			typeof rule.capabilityId === "string" ? this.options.registry.getCapability(rule.capabilityId) : undefined,
			typeof rule.toolId === "string" ? this.options.registry.getTool(rule.toolId) : undefined,
			typeof rule.integrationId === "string" ? this.options.registry.getIntegration(rule.integrationId) : undefined,
		].filter((descriptor) => descriptor !== undefined);
		if (descriptors.length === 0) return true;
		if (descriptors.some((descriptor) => descriptor.defaultClass !== "ordinary")) return true;
		if (typeof rule.operation === "string") {
			return this.options.registry
				.classificationsFor(rule.operation)
				.some((classification) => classification.class !== "ordinary");
		}
		return false;
	}

	private parseRule(
		value: unknown,
		scope: PolicyFileScope,
		filePath: string,
		index: number,
	): { rule?: PermissionRule; warnings?: string[]; failures?: FileFailureDraft[] } {
		const warnings: string[] = [];
		const failures: FileFailureDraft[] = [];
		if (!isRecord(value)) return { failures: [this.failure(scope, filePath)] };
		for (const key of Object.keys(value)) {
			if (RULE_FIELDS.has(key)) continue;
			return { failures: [this.failure(scope, filePath)] };
		}
		for (const key of Object.keys(value).filter((key) => WIDENING_FIELDS.has(key))) {
			warnings.push(this.warning(scope, filePath, index, `${key} cannot grant, trust, or widen authority; field ignored`));
		}
		if (scope === "repo" && value.effect === "allow") {
			warnings.push(this.warning(scope, filePath, index, "repo allow is ignored; repository files are deny-only"));
			return { warnings };
		}
		if (value.effect !== "allow" && value.effect !== "deny") return { warnings, failures: [this.failure(scope, filePath)] };
		if (value.duration !== "once" && value.duration !== "session" && value.duration !== "persistent") {
			return { warnings, failures: [this.failure(scope, filePath)] };
		}
		if (value.duration === "once") {
			warnings.push(this.warning(scope, filePath, index, "once grants require atomic runtime consumption and are not file rules"));
			return { warnings };
		}
		if (scope === "repo" && value.duration !== "persistent") {
			return { warnings, failures: [this.failure(scope, filePath)] };
		}
		if (value.effect === "allow" && value.createdBy !== undefined && value.createdBy !== "user") {
			warnings.push(this.warning(scope, filePath, index, "agent-created allow is ignored"));
			return { warnings };
		}
		if (scope === "global" && value.effect === "allow" && value.duration !== "persistent") {
			warnings.push(this.warning(scope, filePath, index, "global allow must be persistent and exact"));
			return { warnings };
		}
		if (scope === "session" && value.effect === "allow" && value.duration !== "session") {
			warnings.push(this.warning(scope, filePath, index, "session allow must have session duration"));
			return { warnings };
		}
		if (!isCanonicalExactId(value.id)) {
			warnings.push(this.warning(scope, filePath, index, "rule ID is not a canonical exact ID; regexes, globs, and wildcards have no effect"));
			return { warnings };
		}
		const repoId = value.repoId ?? (scope === "global" ? undefined : this.options.repo.id);
		if (repoId === undefined) {
			warnings.push(this.warning(scope, filePath, index, "global rules must name an exact repoId"));
			return { warnings };
		}
		for (const [key, kind] of [
			["capabilityId", "capabilityId"],
			["toolId", "toolId"],
			["integrationId", "integrationId"],
			["operation", "operation"],
			["repoId", "repoId"],
			["workerId", "workerId"],
		] as const) {
			const candidate = key === "repoId" ? repoId : value[key];
			if (candidate === undefined) continue;
			if (!this.validRegisteredId(candidate, kind)) {
				warnings.push(
					this.warning(
						scope,
						filePath,
						index,
						`${key} is not a registered canonical exact ID; regexes, globs, wildcards, and unknown IDs have no effect`,
					),
				);
				return { warnings };
			}
		}
		if (scope === "repo" && repoId !== this.options.repo.id) {
			warnings.push(this.warning(scope, filePath, index, "a repo file cannot restrict a different repoId"));
			return { warnings };
		}
		if (scope === "global" && value.effect === "allow" && this.standingSensitiveAllow(value)) {
			warnings.push(this.warning(scope, filePath, index, "standing global allow is limited to a proven ordinary exact operation"));
			return { warnings };
		}
		return {
			warnings,
			rule: {
				id: value.id,
				scope,
				effect: value.effect,
				duration: value.duration,
				repoId: repoId as ExactId,
				createdBy: "user",
				...(value.capabilityId !== undefined ? { capabilityId: value.capabilityId as ExactId } : {}),
				...(value.toolId !== undefined ? { toolId: value.toolId as ExactId } : {}),
				...(value.integrationId !== undefined ? { integrationId: value.integrationId as ExactId } : {}),
				...(value.operation !== undefined ? { operation: value.operation as ExactId } : {}),
				...(value.workerId !== undefined ? { workerId: value.workerId as ExactId } : {}),
			},
		};
	}

	private loadFile(scope: PolicyFileScope, filePath: string): LoadedFile {
		const resolved = path.resolve(filePath);
		let raw: string;
		try {
			raw = readFileSync(resolved, "utf8");
		} catch (error) {
			const code = isRecord(error) ? String(error.code ?? "") : "";
			if (code === "ENOENT") {
				return { scope, filePath: resolved, signature: "missing", rules: [], warnings: [], failures: [] };
			}
			return {
				scope,
				filePath: resolved,
				signature: `unreadable:${code || "unknown"}`,
				rules: [],
				warnings: [],
				failures: [this.failure(scope, resolved)],
			};
		}
		const base = { scope, filePath: resolved, signature: `present:${raw}`, rules: [], warnings: [], failures: [] } as LoadedFile;
		let document: unknown;
		try {
			document = JSON.parse(raw);
			validateDocumentShape(document);
		} catch {
			base.failures.push(this.failure(scope, resolved));
			return base;
		}
		const record = document as unknown as Record<string, unknown>;
		for (const key of Object.keys(record)) {
			if (key === "version" || key === "rules") continue;
			if (["trust", "trusted", "trustedIntegrations", "defaults", "roles", "modes", "workers"].includes(key)) {
				base.warnings.push(this.warning(scope, resolved, null, `${key} cannot grant, trust, or widen authority; field ignored`));
				continue;
			}
			base.failures.push(this.failure(scope, resolved));
		}
		if (!Array.isArray(record.rules)) return base;
		for (const [index, value] of record.rules.entries()) {
			const parsed = this.parseRule(value, scope, resolved, index);
			if (parsed.rule) base.rules.push(parsed.rule);
			base.warnings.push(...(parsed.warnings ?? []));
			base.failures.push(...(parsed.failures ?? []));
		}
		return base;
	}

	reload(): PolicySnapshot {
		const files = [
			...(this.options.globalFile ? [{ scope: "global" as const, filePath: this.options.globalFile }] : []),
			{ scope: "repo" as const, filePath: this.options.repo.filePath },
			...(this.options.sessionFile ? [{ scope: "session" as const, filePath: this.options.sessionFile }] : []),
		];
		const loaded = files.map((file) => this.loadFile(file.scope, file.filePath));
		const signature = JSON.stringify(loaded.map((file) => [file.scope, file.filePath, file.signature]));
		if (this.lastSignature === null) this.current.version = 1;
		else if (signature !== this.lastSignature) this.current.version += 1;
		this.lastSignature = signature;

		const rules: PermissionRule[] = [];
		const warnings: string[] = [];
		const failures: PolicyFileFailureRecord[] = [];
		const seenRules = new Map<string, string>();
		for (const file of loaded) {
			warnings.push(...file.warnings);
			failures.push(...file.failures.map((failure) => this.materializeFailure(failure)));
			for (const rule of file.rules) {
				const previous = seenRules.get(rule.id);
				if (previous !== undefined) {
					failures.push(this.materializeFailure(this.failure(file.scope, file.filePath)));
					continue;
				}
				seenRules.set(rule.id, file.scope);
				rules.push(rule);
			}
		}
		rules.sort((left, right) => left.id.localeCompare(right.id));
		warnings.sort();
		failures.sort((left, right) => left.ruleId.localeCompare(right.ruleId));
		const warningSet = new Set(warnings);
		for (const warning of warnings) {
			if (this.lastWarnings.has(warning)) continue;
			try {
				this.options.onWarning?.(warning);
			} catch {
				// A diagnostic UI cannot become another policy decision path.
			}
		}
		this.lastWarnings = warningSet;
		this.current = {
			version: this.current.version,
			rules: clone(rules),
			warnings: clone(warnings),
			failures: clone(failures),
			filePaths: loaded.map((file) => file.filePath),
		};
		return this.snapshot;
	}
}

export function createPolicyFileLoader(options: PolicyFileLoaderOptions): PolicyFileLoader {
	return new VersionedPolicyFileLoader(options);
}

/** True when a path names a policy file; used by the production mutation guard. */
export function isPolicyFilePath(candidate: string, policyFiles: readonly string[], cwd: string): boolean {
	const resolvePotential = (value: string): string => {
		const absolute = path.resolve(cwd, value);
		try {
			return realpathSync(absolute);
		} catch {
			try {
				return path.join(realpathSync(path.dirname(absolute)), path.basename(absolute));
			} catch {
				return absolute;
			}
		}
	};
	const target = resolvePotential(candidate);
	return policyFiles.some((file) => resolvePotential(file) === target);
}
