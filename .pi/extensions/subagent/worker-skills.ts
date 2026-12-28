// Worker skill selection: role baseline metadata, exact skill file/registry
// construction and selection. Domain-only; no runtime or persistence state.

import { existsSync, statSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadSkills } from "@earendil-works/pi-coding-agent";

import {
	createSkillRegistry,
	discoverUserOnlySkills,
	type AuthorizationContext,
	type SkillDescriptor,
	type SkillEligibility,
	type SkillRegistry,
	type SkillSelectionContext,
	type SkillSelectionResult,
	type SkillTrigger,
} from "../orchestrator/events.ts";
import { sanitizeWorkerContext } from "./worker-brief.ts";
import { workerRepoId } from "./worker-authorization.ts";
import { getRoleBaselineSkills, sanitizeSkills } from "./worker-options.ts";

function extractSkillNameFromEntry(entry: string): string | null {
	const normalized = path.posix.normalize(entry.replace(/\\/g, "/")).replace(/\/+$/, "");
	if (!normalized || normalized === "." || normalized === "..") return null;
	if (!normalized.includes("/")) return normalized.toLowerCase();
	const base = path.posix.basename(normalized);
	if (base.toLowerCase() === "skill.md") {
		const parent = path.posix.basename(path.posix.dirname(normalized));
		return parent && parent !== "." && parent !== "/" ? parent.toLowerCase() : null;
	}
	return base.toLowerCase();
}

function isBareSkillReference(entry: string): boolean {
	const normalized = entry.trim().replace(/\\/g, "/");
	if (!normalized || normalized === "." || normalized === "..") return false;
	return !normalized.includes("/");
}

function isSkillsRootEntry(entry: string): boolean {
	const normalized = path.posix.normalize(entry.replace(/\\/g, "/")).replace(/\/+$/, "");
	return normalized === "skills" || normalized.endsWith("/skills");
}

function resolveSkillFileSync(skillName: string, cwd: string): string | undefined {
	const localSkill = path.join(cwd, "skills", skillName, "SKILL.md");
	if (existsSync(localSkill)) return localSkill;
	const harnessRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
	const harnessSkill = path.join(harnessRoot, "skills", skillName, "SKILL.md");
	if (existsSync(harnessSkill)) return harnessSkill;
	return undefined;
}

interface ResolvedWorkerSkills {
	paths: string[] | undefined;
	eligibleSkillIds: string[];
}

interface ResolveWorkerSkillOptions {
	registry?: SkillRegistry;
	mode: AuthorizationContext["mode"];
}

function harnessSkillsRoot(): string {
	return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

function existingSkillFile(candidate: string): string | undefined {
	if (!existsSync(candidate)) return undefined;
	let file = candidate;
	if (statSync(candidate).isDirectory()) file = path.join(candidate, "SKILL.md");
	if (!existsSync(file) || !statSync(file).isFile()) return undefined;
	return file;
}

function resolveExplicitSkillFile(entry: string, cwd: string): string | undefined {
	const direct = existingSkillFile(path.isAbsolute(entry) ? entry : path.resolve(cwd, entry));
	if (direct) return direct;
	// Catalog lookup by name is only for bare skill IDs. A missing explicit
	// path must reject the offending path instead of mounting a same-basename
	// catalog skill.
	if (!isBareSkillReference(entry)) return undefined;
	const name = extractSkillNameFromEntry(entry);
	return name ? resolveSkillFileSync(name, cwd) : undefined;
}

/** Reviewed production trigger/eligibility metadata for canonical agent-loadable skills. */
const PRODUCTION_SKILL_SELECTION: Readonly<
	Record<string, { triggers: readonly SkillTrigger[]; eligibility: SkillEligibility }>
> = {
	tdd: { triggers: [{ on: "implementation", roles: ["coder"] }], eligibility: {} },
	commit: { triggers: [{ on: "implementation", roles: ["coder"] }], eligibility: {} },
	"prove-it-works": { triggers: [{ on: "implementation", roles: ["coder"] }], eligibility: {} },
	"review-change": { triggers: [{ on: "review", roles: ["reviewer"] }], eligibility: {} },
	interrogate: { triggers: [{ on: "review", roles: ["security-reviewer"] }], eligibility: {} },
	"diagnosing-bugs": {
		triggers: [{ on: "implementation", roles: ["coder"], modes: ["auto", "implement"] }],
		eligibility: { modes: ["auto", "implement"], roles: ["coder"] },
	},
};

/** Build descriptors only for actual files; explicit unknown IDs remain unknown to the selector. */
function createDefaultWorkerSkillRegistry(
	role: string | undefined,
	explicitSkills: readonly string[],
	cwd: string,
): SkillRegistry {
	const registry = createSkillRegistry();
	const harnessRoot = harnessSkillsRoot();
	const userOnly = new Set([
		...discoverUserOnlySkills(),
		...discoverUserOnlySkills(cwd),
		...discoverUserOnlySkills(harnessRoot),
	]);
	const baseline = getRoleBaselineSkills(role);
	const normalizedRole = role?.trim().toLowerCase();
	const candidates = new Map<string, { file: string; mountPath: string; source: string }>();
	const add = (id: string, file: string, source: string, mountPath = file): void => {
		const existing = candidates.get(id);
		if (existing && path.resolve(existing.file) !== path.resolve(file)) {
			throw new Error(`Conflicting paths for exact skill ID ${id} (${source}); reference rejected.`);
		}
		candidates.set(id, { file, mountPath, source });
	};
	for (const name of baseline) {
		const file = resolveSkillFileSync(name, cwd);
		if (file) add(name, file, `role default ${name}`);
	}
	for (const [name, metadata] of Object.entries(PRODUCTION_SKILL_SELECTION)) {
		// Register only skills that can actually be selected for this role. A
		// malformed unrelated catalog skill must not reject a valid role request.
		if (!normalizedRole) continue;
		const triggerMatches = metadata.triggers.some(
			(trigger) => trigger.roles === undefined || trigger.roles.some((r) => r.toLowerCase() === normalizedRole),
		);
		const eligibilityMatches =
			metadata.eligibility.roles === undefined ||
			metadata.eligibility.roles.some((r) => r.toLowerCase() === normalizedRole);
		if (!triggerMatches || !eligibilityMatches) continue;
		const file = resolveSkillFileSync(name, cwd);
		if (file) add(name, file, name);
	}
	for (const entry of explicitSkills) {
		if (isSkillsRootEntry(entry)) {
			throw new Error(
				`Skill reference "${entry}" rejected (malformed): cannot mount an entire skills directory; select exact eligible skills so user-only skills remain locked.`,
			);
		}
		const id = extractSkillNameFromEntry(entry);
		const directPath = path.isAbsolute(entry) ? entry : path.resolve(cwd, entry);
		const direct = existingSkillFile(directPath);
		const directIsFile = existsSync(directPath) && statSync(directPath).isFile();
		const file = resolveExplicitSkillFile(entry, cwd);
		if (id && file) {
			// A bare name resolved through the harness catalog must not be forwarded
			// as a child-cwd-relative path. Preserve a relative reference only when
			// that exact file is directly addressable from the child's cwd.
			const mountPath = !path.isAbsolute(entry) && directIsFile && direct && path.resolve(direct) === path.resolve(file)
				? entry
				: file;
			add(id, file, entry, mountPath);
		}
	}

	if (candidates.size === 0) return registry;
	// Validate the exact files with the same loader the child uses. This catches
	// frontmatter name/description errors, actual user-only flags, duplicate files,
	// and cross-reference name collisions before a worker is spawned.
	const loaded = loadSkills({
		cwd,
		skillPaths: [...candidates.values()].map((candidate) => candidate.file),
		includeDefaults: false,
	});
	if (loaded.diagnostics.length > 0) {
		const sourceByFile = new Map<string, string>();
		for (const candidate of candidates.values()) {
			sourceByFile.set(path.resolve(candidate.file), candidate.source);
		}
		const detail = loaded.diagnostics
			.map((diagnostic) => {
				const diagnosticPath = (diagnostic as { path?: unknown }).path;
				const source = typeof diagnosticPath === "string" ? sourceByFile.get(path.resolve(diagnosticPath)) : undefined;
				const where = source ? ` for "${source}"` : typeof diagnosticPath === "string" && diagnosticPath ? ` (${diagnosticPath})` : "";
				return `${diagnostic.type}: ${diagnostic.message}${where}`;
			})
			.join("; ");
		throw new Error(String(sanitizeWorkerContext(`Skill reference rejected (${detail})`)));
	}
	const loadedByFile = new Map(loaded.skills.map((skill) => [path.resolve(skill.filePath), skill]));
	for (const [id, candidate] of candidates) {
		const { file, mountPath, source } = candidate;
		const actual = loadedByFile.get(path.resolve(file));
		if (!actual) throw new Error(`Skill reference "${source}" did not resolve to exactly one loadable file; reference rejected.`);
		if (actual.name !== id) {
			throw new Error(`Skill reference "${source}" resolves to a different skill name ${actual.name}; reference rejected.`);
		}
		const invocation: SkillDescriptor["invocation"] =
			userOnly.has(id.toLowerCase()) || actual.disableModelInvocation ? "user-only" : "agent-loadable";
		const metadata = invocation === "agent-loadable" ? PRODUCTION_SKILL_SELECTION[id.toLowerCase()] : undefined;
		registry.registerSkill({
			id,
			path: mountPath,
			invocation,
			triggers: metadata?.triggers ?? [],
			eligibility: metadata?.eligibility ?? {},
			roleDefaultFor: role && baseline.includes(id) ? [role] : [],
			body: "",
		});
	}
	return registry;
}

function workerSkillReference(registry: SkillRegistry, entry: string, cwd: string): string {
	const directPath = path.isAbsolute(entry) ? entry : path.resolve(cwd, entry);
	const canUseBasename = isBareSkillReference(entry) || Boolean(existingSkillFile(directPath));
	const name = canUseBasename ? extractSkillNameFromEntry(entry) : null;
	const candidates = [...new Set([entry, name, directPath].filter((id): id is string => Boolean(id)))];
	for (const candidate of candidates) {
		if (registry.getSkill(candidate)) return candidate;
	}
	return name ?? entry;
}

export function resolveWorkerSkills(
	role: string | undefined,
	explicitSkills: readonly string[] | undefined,
	cwd: string,
	options: ResolveWorkerSkillOptions,
): ResolvedWorkerSkills {
	if (Array.isArray(explicitSkills)) {
		for (const entry of explicitSkills as readonly unknown[]) {
			if (typeof entry !== "string") {
				const offending = entry === undefined ? "undefined" : JSON.stringify(entry);
				throw new Error(
					String(
						sanitizeWorkerContext(
							`Skill reference ${offending} rejected (malformed): expected a skill name or path string.`,
						),
					),
				);
			}
		}
	}
	const cleanedExplicit = sanitizeSkills(explicitSkills) ?? [];
	const registry = options.registry ?? createDefaultWorkerSkillRegistry(role, cleanedExplicit, cwd);
	const normalizedRole = role ?? "worker";
	const intent: SkillSelectionContext["intent"] =
		normalizedRole === "reviewer" || normalizedRole === "security-reviewer"
			? "review"
			: normalizedRole === "explore" || normalizedRole === "research" || normalizedRole === "oracle"
				? "research"
				: "implementation";
	const context: SkillSelectionContext = {
		mode: options.mode,
		role: normalizedRole,
		repoId: workerRepoId(cwd),
		intent,
	};
	const selections: SkillSelectionResult[] = [registry.selectSkills(context)];
	const referenceOrder: string[] = [];
	for (const entry of cleanedExplicit) {
		const reference = workerSkillReference(registry, entry, cwd);
		if (!referenceOrder.includes(reference)) referenceOrder.push(reference);
		const selected = registry.selectSkills(context, {
			includeAutomatic: false,
			includeRoleDefaults: false,
			agentReference: reference,
		});
		selections.push(selected);
		for (const rejection of selected.rejectedReferences) {
			const message = sanitizeWorkerContext(
				`Skill reference "${entry}" rejected (${rejection.code}): ${rejection.remedy}`,
			);
			throw new Error(String(message));
		}
	}
	const loaded = new Map<string, SkillDescriptor>();
	for (const selection of selections) {
		for (const descriptor of selection.loadedSkills) loaded.set(descriptor.id, descriptor);
	}
	const baselineRank = new Map(getRoleBaselineSkills(role).map((id, index) => [id, index]));
	const automaticRank = new Map(selections[0]!.loadedSkills.map((descriptor, index) => [descriptor.id, index]));
	const explicitRank = new Map(referenceOrder.map((id, index) => [id, index]));
	const orderGroup = (id: string): number =>
		baselineRank.has(id) ? 0 : automaticRank.has(id) ? 1 : explicitRank.has(id) ? 2 : 3;
	const orderRank = (id: string): number =>
		baselineRank.get(id) ?? automaticRank.get(id) ?? explicitRank.get(id) ?? Number.MAX_SAFE_INTEGER;
	const ordered = [...loaded.values()].sort((left, right) => {
		return (
			orderGroup(left.id) - orderGroup(right.id) ||
			orderRank(left.id) - orderRank(right.id) ||
			left.id.localeCompare(right.id)
		);
	});
	const paths: string[] = [];
	const seenPaths = new Set<string>();
	for (const descriptor of ordered) {
		if (!descriptor.path) throw new Error(`Selected skill ${descriptor.id} has no exact mount path.`);
		const canonical = path.resolve(cwd, descriptor.path);
		if (seenPaths.has(canonical)) continue;
		seenPaths.add(canonical);
		paths.push(descriptor.path);
	}
	return {
		paths: paths.length > 0 ? paths : undefined,
		eligibleSkillIds: [...loaded.keys()].sort(),
	};
}
