// Wave 4 R4: deterministic per-group input fingerprints with simulated shadow
// hits. Identities are derived from the actual launcher plan and conservative
// old/new closure over supplied graph snapshots. No cache writes, no reuse, and
// no execution skipping are implemented; every group remains scheduled for the
// full uncached gate.
//
// security.environment accepts keyed HMAC-SHA256 digests only (never raw
// environment maps): { effectiveDigest, declaredDigest?, executionEnvironmentDigest? }
// or the alias { environmentDigest, executionEnvironmentDigest? } / a 64-hex
// digest string. Raw declared/effective/sanitized maps are rejected.

import crypto from "node:crypto";
import path from "node:path";

import { planTestRun } from "./run-subagent-tests.mjs";
import {
	FULL_FALLBACK_TARGET,
	SHADOW_PROPOSAL_LABEL,
	computeShadowClosure,
} from "./shadow-closure.mjs";

export { FULL_FALLBACK_TARGET };

export const GROUP_FINGERPRINT_SCHEMA_VERSION = 1;
export const SIMULATED_GROUP_HIT_LABEL = "simulated-proposed-hit";
export const REUSE_DISABLED_REASON = "reuse-disabled-no-security-closure-approval";

function isPlainObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizePath(value) {
	let result = String(value).replaceAll("\\", "/").replace(/\/+/g, "/");
	while (result.startsWith("./")) result = result.slice(2);
	return result;
}

function uniqueSorted(values) {
	return [...new Set(values)].sort();
}

function canonicalJson(value) {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object") {
		const keys = Object.keys(value)
			.filter((key) => value[key] !== undefined)
			.sort();
		return `{${keys
			.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}

function digest(value) {
	return crypto.createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function sortedReasons(reasons) {
	const byKey = new Map();
	for (const reason of reasons) byKey.set(canonicalJson(reason), reason);
	return [...byKey.keys()].sort().map((key) => byKey.get(key));
}

function isJsonSafe(value) {
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (Array.isArray(value)) return value.every(isJsonSafe);
	if (isPlainObject(value)) {
		return Object.entries(value).every(
			([key, item]) => key.length > 0 && item !== undefined && isJsonSafe(item),
		);
	}
	return false;
}

function normalizeScalarMap(raw, label, reasons) {
	if (!isPlainObject(raw)) {
		reasons.push({ kind: "incomplete-security-input", detail: `${label} must be an object` });
		return null;
	}
	const out = {};
	for (const key of Object.keys(raw).sort()) {
		const value = raw[key];
		if (
			value === null ||
			typeof value === "string" ||
			typeof value === "number" ||
			typeof value === "boolean"
		) {
			out[key] = String(value);
		} else {
			reasons.push({
				kind: "incomplete-security-input",
				detail: `${label}.${key} must be a scalar value`,
			});
		}
	}
	return out;
}

const KEYED_DIGEST_PATTERN = /^(?:hmac-sha256:)?[0-9a-f]{64}$/i;

function normalizeKeyedDigest(value) {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (!KEYED_DIGEST_PATTERN.test(trimmed)) return null;
	return trimmed.toLowerCase().replace(/^hmac-sha256:/, "");
}

function normalizeEnvironmentDigest(raw, reasons) {
	const environment = { declaredDigest: null, effectiveDigest: null, executionDigest: null };
	if (typeof raw === "string") {
		const digestValue = normalizeKeyedDigest(raw);
		if (digestValue) environment.effectiveDigest = digestValue;
		else {
			reasons.push({
				kind: "incomplete-security-input",
				detail: "security.environment must be a keyed HMAC-SHA256 digest",
			});
		}
		return environment;
	}
	if (!isPlainObject(raw)) {
		reasons.push({
			kind: "incomplete-security-input",
			detail: "security.environment must be a keyed HMAC-SHA256 environment digest",
		});
		return environment;
	}

	for (const field of ["declared", "effective", "sanitized", "env"]) {
		if (isPlainObject(raw[field])) {
			reasons.push({
				kind: "incomplete-security-input",
				detail: `security.environment.${field} raw values are not accepted; supply keyed HMAC digests`,
			});
		}
	}

	const effectiveCandidates = [
		raw.effectiveDigest,
		raw.environmentDigest,
		raw.digest,
		raw.effective,
		raw.sanitized,
	];
	for (const candidate of effectiveCandidates) {
		const value = normalizeKeyedDigest(candidate);
		if (value) {
			environment.effectiveDigest = value;
			break;
		}
	}
	if (!environment.effectiveDigest) {
		reasons.push({
			kind: "incomplete-security-input",
			detail:
				"security.environment must provide an effective keyed HMAC-SHA256 digest (effectiveDigest or environmentDigest)",
		});
	}
	const executionDigest = normalizeKeyedDigest(raw.executionEnvironmentDigest);
	if (raw.executionEnvironmentDigest !== undefined && !executionDigest) {
		reasons.push({
			kind: "incomplete-security-input",
			detail: "security.environment.executionEnvironmentDigest must be a keyed HMAC-SHA256 digest",
		});
	} else if (executionDigest) {
		environment.executionDigest = executionDigest;
	}
	const declaredValue =
		raw.declaredDigest ?? raw.declaredEnvironmentDigest ?? raw.declared;
	if (raw.declaredDigest !== undefined || raw.declaredEnvironmentDigest !== undefined || raw.declared !== undefined) {
		const declaredDigest = normalizeKeyedDigest(declaredValue);
		if (declaredDigest) environment.declaredDigest = declaredDigest;
		else if (!isPlainObject(raw.declared)) {
			reasons.push({
				kind: "incomplete-security-input",
				detail: "security.environment.declaredDigest must be a keyed HMAC-SHA256 digest",
			});
		}
	}
	return environment;
}

function normalizeSecurity(raw, reasons) {
	const start = reasons.length;
	const result = {
		environment: { declaredDigest: null, effectiveDigest: null, executionDigest: null },
		versions: { runtime: null, tools: null, dependencies: null },
		sanitizer: { version: null, policyVersion: null },
		isolation: { mode: null, plan: null, statefulFiles: [] },
	};
	if (!isPlainObject(raw)) {
		reasons.push({ kind: "incomplete-security-input", detail: "security object required" });
		return { ...result, complete: false };
	}

	result.environment = normalizeEnvironmentDigest(raw.environment, reasons);

	const versions = raw.versions;
	if (!isPlainObject(versions)) {
		reasons.push({
			kind: "incomplete-security-input",
			detail: "security.versions must be an object",
		});
	} else {
		result.versions.runtime = normalizeScalarMap(
			versions.runtime,
			"security.versions.runtime",
			reasons,
		);
		result.versions.tools = normalizeScalarMap(
			versions.tools,
			"security.versions.tools",
			reasons,
		);
		result.versions.dependencies = normalizeScalarMap(
			versions.dependencies,
			"security.versions.dependencies",
			reasons,
		);
	}

	const sanitizer = raw.sanitizer;
	if (!isPlainObject(sanitizer)) {
		reasons.push({
			kind: "incomplete-security-input",
			detail: "security.sanitizer must be an object",
		});
	} else {
		for (const field of ["version", "policyVersion"]) {
			const value = sanitizer[field];
			if (typeof value !== "string" || !value.trim()) {
				reasons.push({
					kind: "incomplete-security-input",
					detail: `security.sanitizer.${field} must be a non-empty string`,
				});
			} else {
				result.sanitizer[field] = value.trim();
			}
		}
	}

	const isolation = raw.isolation;
	if (!isPlainObject(isolation)) {
		reasons.push({
			kind: "incomplete-security-input",
			detail: "security.isolation must be an object",
		});
	} else {
		if (typeof isolation.mode !== "string" || !isolation.mode.trim()) {
			reasons.push({
				kind: "incomplete-security-input",
				detail: "security.isolation.mode must be a non-empty string",
			});
		} else {
			result.isolation.mode = isolation.mode.trim();
		}
		if (!isPlainObject(isolation.plan) || !isJsonSafe(isolation.plan)) {
			reasons.push({
				kind: "incomplete-security-input",
				detail: "security.isolation.plan must be a JSON-safe object",
			});
		} else {
			result.isolation.plan = isolation.plan;
			const stateful = isolation.plan.statefulFiles;
			if (stateful !== undefined) {
				if (
					!Array.isArray(stateful) ||
					stateful.some((file) => typeof file !== "string" || file.length === 0)
				) {
					reasons.push({
						kind: "incomplete-security-input",
						detail: "security.isolation.plan.statefulFiles must be a string array",
					});
				} else {
					result.isolation.statefulFiles = uniqueSorted(stateful.map(normalizePath));
				}
			}
		}
	}

	return { ...result, complete: reasons.length === start };
}

function normalizeExecution(raw, reasons) {
	if (!isPlainObject(raw)) {
		reasons.push({ kind: "incomplete-execution-input", detail: "execution object required" });
		return null;
	}
	const { command, timeoutSeconds, cwd } = raw;
	if (typeof command !== "string" || !command.trim()) {
		reasons.push({
			kind: "incomplete-execution-input",
			detail: "execution.command must be a non-empty string",
		});
	}
	if (typeof timeoutSeconds !== "number" || !Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
		reasons.push({
			kind: "incomplete-execution-input",
			detail: "execution.timeoutSeconds must be a positive number",
		});
	}
	if (typeof cwd !== "string" || !cwd.trim()) {
		reasons.push({
			kind: "incomplete-execution-input",
			detail: "execution.cwd must be a non-empty string",
		});
	}
	if (reasons.length > 0) return null;
	return { command: command.trim(), timeoutSeconds, cwd: cwd.trim() };
}

// Derive deterministic group/isolated entries from the real launcher plan.
export function deriveShadowGroupEntries({
	plan,
	args,
	repoRoot = process.cwd(),
	groups,
} = {}) {
	const resolvedPlan = plan ?? planTestRun({ args, repoRoot, groups });
	if (
		!isPlainObject(resolvedPlan) ||
		!Array.isArray(resolvedPlan.grouped) ||
		!Array.isArray(resolvedPlan.isolated)
	) {
		throw new Error("shadow groups require a launcher plan with grouped and isolated arrays");
	}
	const relative = (file) => {
		if (typeof file !== "string" || file.length === 0) {
			throw new Error("shadow group plan contains an invalid file path");
		}
		const rel = path.isAbsolute(file) ? path.relative(repoRoot, file) : file;
		const normalized = normalizePath(rel);
		if (!normalized || normalized.startsWith("../") || normalized === "..") {
			throw new Error(`shadow group file is outside repoRoot: ${file}`);
		}
		return normalized;
	};
	const seen = new Set();
	const claim = (files, id) => {
		for (const file of files) {
			if (seen.has(file)) throw new Error(`shadow group plan duplicates file ${file} (${id})`);
			seen.add(file);
		}
	};
	const entries = [];
	for (const group of resolvedPlan.grouped) {
		if (
			!isPlainObject(group) ||
			typeof group.name !== "string" ||
			!group.name ||
			!Array.isArray(group.files) ||
			group.files.length === 0
		) {
			throw new Error("shadow group plan contains an invalid grouped entry");
		}
		const id = `group:${group.name}`;
		const files = uniqueSorted(group.files.map(relative));
		claim(files, id);
		entries.push({
			id,
			name: group.name,
			kind: "group",
			files,
			stateful: false,
			isolation: {
				mode: "group-entry",
				process: "grouped-process",
				batched: true,
				sharesModuleGraph: true,
			},
		});
	}
	const isolatedFiles = uniqueSorted(resolvedPlan.isolated.map(relative));
	for (const file of isolatedFiles) {
		const id = `isolated:${file}`;
		claim([file], id);
		entries.push({
			id,
			name: file,
			kind: "isolated",
			files: [file],
			stateful: true,
			isolation: {
				mode: "isolated-process",
				process: "isolated-process",
				batched: false,
				sharesModuleGraph: false,
			},
		});
	}
	return entries;
}

function snapshotData(raw) {
	const obj = isPlainObject(raw) ? raw : {};
	const list = (value) =>
		Array.isArray(value)
			? value.filter((item) => typeof item === "string" && item.length > 0).map(normalizePath)
			: [];
	const edgesRaw = obj.edges ?? obj.imports;
	const edges = [];
	if (Array.isArray(edgesRaw)) {
		for (const entry of edgesRaw) {
			if (
				!isPlainObject(entry) ||
				typeof entry.from !== "string" ||
				!entry.from ||
				typeof entry.to !== "string" ||
				!entry.to
			) {
				continue;
			}
			edges.push({
				from: normalizePath(entry.from),
				to: normalizePath(entry.to),
				kind: typeof entry.kind === "string" ? entry.kind : "import",
			});
		}
	}
	const negatives = [];
	if (Array.isArray(obj.negativeDependencies)) {
		for (const item of obj.negativeDependencies) {
			const pattern =
				typeof item === "string"
					? item
					: isPlainObject(item)
						? (item.pattern ?? item.glob ?? item.path)
						: null;
			if (typeof pattern !== "string" || pattern.length === 0) continue;
			negatives.push({
				id: isPlainObject(item) && typeof item.id === "string" ? item.id : normalizePath(pattern),
				pattern: normalizePath(pattern),
			});
		}
	}
	return {
		files: list(obj.files),
		edges,
		configs: list(obj.configs),
		fixtures: list(obj.fixtures),
		generated: list(obj.generated),
		negativeDependencies: negatives,
	};
}

function normalizeNegativeList(raw) {
	const out = [];
	if (!Array.isArray(raw)) return out;
	for (const item of raw) {
		if (typeof item === "string" && item.length > 0) {
			out.push({ id: normalizePath(item), pattern: normalizePath(item) });
		} else if (isPlainObject(item)) {
			const pattern = item.pattern ?? item.glob ?? item.path;
			if (typeof pattern === "string" && pattern.length > 0) {
				out.push({
					id: typeof item.id === "string" ? item.id : normalizePath(pattern),
					pattern: normalizePath(pattern),
				});
			}
		}
	}
	return out;
}

function normalizeNegatives(entries) {
	const byKey = new Map();
	for (const entry of entries) {
		byKey.set(canonicalJson(entry), entry);
	}
	return [...byKey.keys()].sort().map((key) => byKey.get(key));
}

function reachableSubgraph(snapshot, startFiles) {
	const visited = new Set(startFiles.map(normalizePath));
	const usedEdges = new Map();
	let changed = true;
	while (changed) {
		changed = false;
		for (const edge of snapshot.edges) {
			if (!visited.has(edge.from)) continue;
			usedEdges.set(canonicalJson(edge), edge);
			if (!visited.has(edge.to)) {
				visited.add(edge.to);
				changed = true;
			}
		}
	}
	return {
		files: [...visited].sort(),
		edges: [...usedEdges.keys()].sort().map((key) => usedEdges.get(key)),
	};
}

function baselineFingerprintMap(raw) {
	const map = new Map();
	if (raw === undefined || raw === null) return map;
	if (raw instanceof Map) {
		for (const [id, fingerprint] of raw) {
			if (typeof id === "string" && typeof fingerprint === "string") map.set(id, fingerprint);
		}
		return map;
	}
	if (!isPlainObject(raw)) return map;
	const source = isPlainObject(raw.fingerprints) ? raw.fingerprints : raw;
	for (const [id, fingerprint] of Object.entries(source)) {
		if (typeof fingerprint === "string") map.set(id, fingerprint);
	}
	return map;
}

export function computeShadowGroups(input = {}) {
	const raw = isPlainObject(input) ? input : {};
	const repoRoot = raw.repoRoot ?? process.cwd();
	const entries = deriveShadowGroupEntries({
		plan: raw.plan,
		args: raw.args,
		repoRoot,
		groups: raw.groups,
	});

	const rawOld = raw.oldGraph ?? raw.oldSnapshot ?? {};
	const rawNew = raw.newGraph ?? raw.newSnapshot ?? {};
	const securityReasons = [];
	const security = normalizeSecurity(raw.security, securityReasons);
	const executionReasons = [];
	const execution = normalizeExecution(raw.execution, executionReasons);

	const oldData = snapshotData(rawOld);
	const newData = snapshotData(rawNew);
	const configs = uniqueSorted([...oldData.configs, ...newData.configs]);
	const fixtures = uniqueSorted([...oldData.fixtures, ...newData.fixtures]);
	const generated = uniqueSorted([...oldData.generated, ...newData.generated]);
	const negatives = normalizeNegatives([
		...oldData.negativeDependencies,
		...newData.negativeDependencies,
		...normalizeNegativeList(raw.negativeDependencies),
	]);
	const sharedInputs = uniqueSorted([...configs, ...fixtures, ...generated]);

	const closure = computeShadowClosure({
		oldGraph: rawOld,
		newGraph: rawNew,
		changedFiles: raw.changedFiles,
		negativeDependencies: raw.negativeDependencies,
		targets: entries.map((entry) => ({
			id: entry.id,
			files: uniqueSorted([...entry.files, ...sharedInputs]),
			negativeDependencies: negatives,
		})),
	});
	const closureTargets = new Map(closure.targets.map((target) => [target.id, target]));

	const statefulFiles = new Set(security.isolation.statefulFiles);
	const statefulReasons = [];
	for (const entry of entries) {
		if (entry.kind !== "group") continue;
		for (const file of entry.files) {
			if (statefulFiles.has(file)) {
				statefulReasons.push({ kind: "stateful-file-grouped", group: entry.id, file });
			}
		}
	}

	const unknownReasons = sortedReasons([
		...(closure.fallback.required ? closure.fallback.reasons : []),
		...securityReasons,
		...executionReasons,
		...statefulReasons,
	]);
	const fallbackRequired = closure.fallback.required || unknownReasons.length > 0;

	const environmentDigest = digest(security.environment);
	const versionsDigest = digest(security.versions);
	const policyDigest = digest(security.sanitizer);
	const isolationDigest = digest(security.isolation);
	const securityDigests = {
		environmentDigest,
		versionsDigest,
		policyDigest,
		isolationDigest,
	};

	const baseline = baselineFingerprintMap(raw.baselineFingerprints ?? raw.baseline);
	const fingerprints = {};
	const groups = entries.map((entry) => {
		const target = closureTargets.get(entry.id);
		const closureRecord =
			closure.fallback.required || !target
				? { decision: "unknown", reasons: unknownReasons }
				: { decision: target.decision, reasons: target.reasons };
		const payload = {
			schemaVersion: GROUP_FINGERPRINT_SCHEMA_VERSION,
			id: entry.id,
			name: entry.name,
			kind: entry.kind,
			files: entry.files,
			stateful: entry.stateful,
			isolation: entry.isolation,
			execution,
			security: securityDigests,
			oldGraph: reachableSubgraph(oldData, entry.files),
			newGraph: reachableSubgraph(newData, entry.files),
			inventory: { configs, fixtures, generated, negativeDependencies: negatives },
			closure: closureRecord,
		};
		const fingerprint = digest(payload);
		fingerprints[entry.id] = fingerprint;

		let status;
		let reasons;
		if (fallbackRequired) {
			status = "unknown";
			reasons = unknownReasons;
		} else if (!target || target.decision !== "exclude") {
			status = "miss";
			reasons = target?.reasons ?? [{ kind: "target-missing" }];
		} else if (!baseline.has(entry.id)) {
			status = "miss";
			reasons = [{ kind: "baseline-missing", id: entry.id }];
		} else if (baseline.get(entry.id) !== fingerprint) {
			status = "miss";
			reasons = [
				{
					kind: "fingerprint-changed",
					id: entry.id,
					detail: "group closure or fixture security identity differs from baseline",
				},
			];
		} else {
			status = "simulated-hit";
			reasons = target.reasons;
		}

		return {
			...entry,
			fingerprint,
			status,
			proposedHit: status === "simulated-hit",
			hitLabel: status === "simulated-hit" ? SIMULATED_GROUP_HIT_LABEL : null,
			countedAs: status,
			cached: false,
			fresh: false,
			proposal: SHADOW_PROPOSAL_LABEL,
			executeInFullGate: true,
			skipsExecution: false,
			reuseAuthorized: false,
			cacheWrite: false,
			reasons,
		};
	});

	const sortedFingerprints = {};
	for (const id of Object.keys(fingerprints).sort()) sortedFingerprints[id] = fingerprints[id];
	const count = (status) => groups.filter((group) => group.status === status).length;

	return {
		schemaVersion: GROUP_FINGERPRINT_SCHEMA_VERSION,
		mode: "shadow-only",
		proposalOnly: true,
		reuseAuthorized: false,
		reuseBlockedReason: REUSE_DISABLED_REASON,
		cacheWrite: false,
		skipsExecution: false,
		executeFullUncached: true,
		executionPolicy: {
			executeFullUncached: true,
			skipsExecution: false,
			reuseAuthorized: false,
			cacheWrite: false,
		},
		fallback: {
			required: fallbackRequired,
			target: fallbackRequired ? FULL_FALLBACK_TARGET : null,
			reasons: unknownReasons,
		},
		securityDigests,
		groups,
		fingerprints: sortedFingerprints,
		counts: {
			compatibilityGroups: entries.filter((entry) => entry.kind === "group").length,
			isolatedFiles: entries.filter((entry) => entry.kind === "isolated").length,
			totalEntries: entries.length,
			simulatedHits: count("simulated-hit"),
			misses: count("miss"),
			unknown: count("unknown"),
			cached: 0,
			fresh: 0,
		},
	};
}
