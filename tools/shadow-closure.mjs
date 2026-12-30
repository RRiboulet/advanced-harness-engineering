// Pure batch dependency closure over supplied old/new graph snapshots.
//
// Public API:
//   computeShadowClosure({ oldGraph, newGraph, changedFiles, negativeDependencies?, targets? })
//   matchGlob(pattern, filePath)
//
// Snapshot shape:
//   {
//     complete: true, files: string[], edges: { from, to, kind? }[],
//     configs?: string[], fixtures?: string[], generated?: string[],
//     unmodeled?: string[], dynamicImports?: string[], childProcesses?: object[],
//     negativeDependencies?: (string | { id?, pattern? | glob? | path? })[]
//   }
// An edge means `from` depends on `to`; both old and new graphs are walked in
// reverse so removed imports and old edges stay in scope. Missing, partial,
// dynamic, unmodeled, or otherwise unknown graph information routes to the
// full uncached gate. Every output is a shadow proposal only: it never skips
// execution, writes cache, or authorizes reuse.

export const SHADOW_PROPOSAL_LABEL = "simulated-shadow-proposal";
export const FULL_FALLBACK_TARGET = "full-uncached-gate";

const STATIC_EDGE_KINDS = new Set([
	"import",
	"require",
	"static",
	"test",
	"config",
	"fixture",
	"generated",
]);

const KNOWN_UNKNOWN_EDGE_KINDS = new Map([
	["dynamic-import", "dynamic-import"],
	["dynamic", "dynamic-import"],
	["child-process", "child-process"],
	["unmodeled-import", "unmodeled-import"],
	["unmodeled", "unmodeled-import"],
	["unknown", "unmodeled-import"],
]);

function normalizePath(value) {
	let result = String(value).replaceAll("\\", "/").replace(/\/+/g, "/");
	while (result.startsWith("./")) result = result.slice(2);
	return result;
}

function stableStringify(value) {
	if (Array.isArray(value)) {
		return `[${value.map((item) => stableStringify(item)).join(",")}]`;
	}
	if (value && typeof value === "object") {
		const keys = Object.keys(value).sort();
		return `{${keys
			.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}

function uniqueSorted(values) {
	return [...new Set(values)].sort();
}

function extensionOf(file) {
	const slash = file.lastIndexOf("/");
	const dot = file.lastIndexOf(".");
	if (dot <= slash) return "";
	return file.slice(dot).toLowerCase();
}

function isDocPath(file) {
	return [".md", ".mdx", ".txt"].includes(extensionOf(file));
}

function isFixturePath(file) {
	return file.startsWith("fixtures/") || file.includes("/fixtures/");
}

function sortedReasons(reasons) {
	const byKey = new Map();
	for (const reason of reasons) byKey.set(stableStringify(reason), reason);
	return [...byKey.keys()].sort().map((key) => byKey.get(key));
}

function pushReason(reasons, reason) {
	reasons.push(reason);
}

function escapeRegexChar(char) {
	return /[\\^$.*+?()[\]{}|]/.test(char) ? `\\${char}` : char;
}

export function matchGlob(pattern, filePath) {
	if (typeof pattern !== "string" || typeof filePath !== "string") return false;
	const normalizedPattern = normalizePath(pattern);
	const normalizedFile = normalizePath(filePath);
	let regex = "^";
	for (let index = 0; index < normalizedPattern.length; index++) {
		const char = normalizedPattern[index];
		if (char === "*") {
			if (normalizedPattern[index + 1] === "*") {
				while (normalizedPattern[index + 1] === "*") index++;
				if (normalizedPattern[index + 1] === "/") {
					index++;
					regex += "(?:.*/)?";
				} else {
					regex += ".*";
				}
			} else {
				regex += "[^/]*";
			}
		} else if (char === "?") {
			regex += "[^/]";
		} else if (char === "[") {
			let cursor = index + 1;
			let group = "[";
			if (normalizedPattern[cursor] === "!" || normalizedPattern[cursor] === "^") {
				group += "^";
				cursor++;
			}
			if (normalizedPattern[cursor] === "]") {
				group += "\\]";
				cursor++;
			}
			while (cursor < normalizedPattern.length && normalizedPattern[cursor] !== "]") {
				group += normalizedPattern[cursor] === "\\" ? "\\\\" : normalizedPattern[cursor];
				cursor++;
			}
			if (cursor < normalizedPattern.length) {
				group += "]";
				index = cursor;
				regex += group;
			} else {
				regex += "\\[";
			}
		} else {
			regex += escapeRegexChar(char);
		}
	}
	regex += "$";
	return new RegExp(regex).test(normalizedFile);
}

function parseStringList(raw, field, snapshotName, fallbackReasons, missingAsFallback = false) {
	if (raw === undefined) {
		if (missingAsFallback) {
			fallbackReasons.push({
				kind: "incomplete-graph",
				snapshot: snapshotName,
				detail: `missing ${field} array`,
			});
		}
		return [];
	}
	if (!Array.isArray(raw)) {
		fallbackReasons.push({
			kind: "incomplete-graph",
			snapshot: snapshotName,
			detail: `invalid ${field} array`,
		});
		return [];
	}
	const values = [];
	for (const item of raw) {
		const value =
			typeof item === "string" ? item : item && typeof item.path === "string" ? item.path : null;
		if (value === null || value.length === 0) {
			fallbackReasons.push({
				kind: "incomplete-graph",
				snapshot: snapshotName,
				detail: `invalid entry in ${field}`,
			});
			continue;
		}
		values.push(normalizePath(value));
	}
	return values;
}

function parseNegativeList(raw, source, fallbackReasons) {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) {
		fallbackReasons.push({
			kind: "invalid-negative-dependency",
			source,
			detail: "negativeDependencies must be an array",
		});
		return [];
	}
	const entries = [];
	for (const item of raw) {
		const pattern =
			typeof item === "string"
				? item
				: item && typeof item === "object"
					? (item.pattern ?? item.glob ?? item.path)
					: null;
		if (typeof pattern !== "string" || pattern.length === 0) {
			fallbackReasons.push({
				kind: "invalid-negative-dependency",
				source,
				detail: "entry must provide a string pattern",
			});
			continue;
		}
		const id =
			item && typeof item === "object" && typeof item.id === "string"
				? item.id
				: pattern;
		entries.push({ id, pattern: normalizePath(pattern), source });
	}
	return entries;
}

function parseSnapshot(raw, snapshotName, fallbackReasons) {
	const snapshot = {
		name: snapshotName,
		files: [],
		edges: [],
		configs: [],
		fixtures: [],
		generated: [],
		unmodeled: [],
		negativeDependencies: [],
	};
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		fallbackReasons.push({ kind: "missing-snapshot", snapshot: snapshotName });
		return snapshot;
	}

	const coverage = raw.coverage;
	if (raw.complete === false || (coverage !== undefined && coverage !== "complete")) {
		fallbackReasons.push({
			kind: "incomplete-graph",
			snapshot: snapshotName,
			detail: coverage === undefined ? "complete=false" : `coverage=${String(coverage)}`,
		});
	} else if (raw.complete !== true && coverage !== "complete") {
		fallbackReasons.push({
			kind: "incomplete-graph",
			snapshot: snapshotName,
			detail: "graph completeness not declared",
		});
	}

	snapshot.files = parseStringList(raw.files, "files", snapshotName, fallbackReasons, true);
	snapshot.configs = parseStringList(raw.configs, "configs", snapshotName, fallbackReasons);
	snapshot.fixtures = parseStringList(raw.fixtures, "fixtures", snapshotName, fallbackReasons);
	snapshot.generated = parseStringList(raw.generated, "generated", snapshotName, fallbackReasons);
	snapshot.unmodeled = parseStringList(raw.unmodeled, "unmodeled", snapshotName, fallbackReasons);

	for (const path of snapshot.unmodeled) {
		pushReason(fallbackReasons, {
			kind: "unmodeled-input",
			snapshot: snapshotName,
			path,
		});
	}

	const dynamicImports = raw.dynamicImports;
	if (dynamicImports !== undefined) {
		if (!Array.isArray(dynamicImports)) {
			fallbackReasons.push({
				kind: "incomplete-graph",
				snapshot: snapshotName,
				detail: "invalid dynamicImports array",
			});
		} else {
			for (const entry of dynamicImports) {
				if (typeof entry === "string" && entry.length > 0) {
					pushReason(fallbackReasons, {
						kind: "dynamic-import",
						snapshot: snapshotName,
						from: normalizePath(entry),
						specifier: null,
					});
				} else if (entry && typeof entry === "object") {
					const from = typeof entry.from === "string" ? normalizePath(entry.from) : null;
					const specifier =
						typeof entry.specifier === "string"
							? entry.specifier
							: typeof entry.path === "string"
								? normalizePath(entry.path)
								: null;
					pushReason(fallbackReasons, {
						kind: "dynamic-import",
						snapshot: snapshotName,
						from,
						specifier,
					});
				} else {
					fallbackReasons.push({
						kind: "incomplete-graph",
						snapshot: snapshotName,
						detail: "invalid dynamic import entry",
					});
				}
			}
		}
	}

	const childProcesses = raw.childProcesses;
	if (childProcesses !== undefined) {
		if (!Array.isArray(childProcesses)) {
			fallbackReasons.push({
				kind: "incomplete-graph",
				snapshot: snapshotName,
				detail: "invalid childProcesses array",
			});
		} else {
			for (const entry of childProcesses) {
				if (!entry || (typeof entry !== "string" && typeof entry !== "object")) {
					fallbackReasons.push({
						kind: "incomplete-graph",
						snapshot: snapshotName,
						detail: "invalid child process entry",
					});
					continue;
				}
				pushReason(fallbackReasons, {
					kind: "child-process",
					snapshot: snapshotName,
					from: typeof entry === "object" && typeof entry.from === "string"
						? normalizePath(entry.from)
						: null,
					command: typeof entry === "string"
						? entry
						: typeof entry.command === "string"
							? entry.command
							: null,
				});
			}
		}
	}

	snapshot.negativeDependencies = parseNegativeList(
		raw.negativeDependencies,
		snapshotName,
		fallbackReasons,
	);

	const rawEdges = raw.edges ?? raw.imports;
	if (!Array.isArray(rawEdges)) {
		fallbackReasons.push({
			kind: "incomplete-graph",
			snapshot: snapshotName,
			detail: "missing edges array",
		});
	} else {
		for (const entry of rawEdges) {
			if (
				!entry ||
				typeof entry.from !== "string" ||
				typeof entry.to !== "string" ||
				entry.from.length === 0 ||
				entry.to.length === 0
			) {
				fallbackReasons.push({
					kind: "incomplete-graph",
					snapshot: snapshotName,
					detail: "invalid edge entry",
				});
				continue;
			}
			const from = normalizePath(entry.from);
			const to = normalizePath(entry.to);
			const kind = typeof entry.kind === "string" ? entry.kind : "import";
			let unknownKind = null;
			if (entry.dynamic === true || kind === "dynamic-import" || kind === "dynamic") {
				unknownKind = "dynamic-import";
			} else if (entry.childProcess === true || kind === "child-process") {
				unknownKind = "child-process";
			} else if (entry.unmodeled === true) {
				unknownKind = "unmodeled-import";
			} else if (KNOWN_UNKNOWN_EDGE_KINDS.has(kind)) {
				unknownKind = KNOWN_UNKNOWN_EDGE_KINDS.get(kind);
			} else if (!STATIC_EDGE_KINDS.has(kind)) {
				unknownKind = "unmodeled-import";
			}
			if (unknownKind) {
				pushReason(fallbackReasons, {
					kind: unknownKind,
					snapshot: snapshotName,
					from,
					to,
					edgeKind: kind,
				});
			}
			snapshot.edges.push({ from, to, kind });
		}
	}

	return snapshot;
}

function addImpact(impacted, path, reason) {
	const normalized = normalizePath(path);
	let entry = impacted.get(normalized);
	if (!entry) {
		entry = new Map();
		impacted.set(normalized, entry);
	}
	const key = stableStringify(reason);
	if (entry.has(key)) return false;
	entry.set(key, reason);
	return true;
}

function reasonsFor(impacted, path) {
	return sortedReasons([...(impacted.get(path)?.values() ?? [])]);
}

function proposalFields(extra) {
	return {
		...extra,
		proposal: SHADOW_PROPOSAL_LABEL,
		executeInFullGate: true,
		skipsExecution: false,
		reuseAuthorized: false,
		cacheWrite: false,
	};
}

export function computeShadowClosure(input = {}) {
	const raw = input && typeof input === "object" ? input : {};
	const fallbackReasons = [];

	const oldSnapshot = parseSnapshot(
		raw.oldGraph ?? raw.oldSnapshot,
		"old",
		fallbackReasons,
	);
	const newSnapshot = parseSnapshot(
		raw.newGraph ?? raw.newSnapshot,
		"new",
		fallbackReasons,
	);
	const snapshots = [oldSnapshot, newSnapshot];

	const inputNegative = parseNegativeList(
		raw.negativeDependencies,
		"input",
		fallbackReasons,
	);
	const negativeDependencies = [
		...oldSnapshot.negativeDependencies,
		...newSnapshot.negativeDependencies,
		...inputNegative,
	];

	const universe = new Set();
	for (const snapshot of snapshots) {
		for (const path of [
			...snapshot.files,
			...snapshot.configs,
			...snapshot.fixtures,
			...snapshot.generated,
			...snapshot.unmodeled,
		]) {
			universe.add(path);
		}
		for (const edge of snapshot.edges) {
			universe.add(edge.from);
			universe.add(edge.to);
		}
	}

	const rawChanged = raw.changedFiles;
	let changedFiles = [];
	if (!Array.isArray(rawChanged)) {
		fallbackReasons.push({ kind: "missing-changed-files" });
	} else {
		const valid = [];
		for (const item of rawChanged) {
			if (typeof item !== "string" || item.length === 0) {
				fallbackReasons.push({ kind: "invalid-changed-file" });
				continue;
			}
			valid.push(normalizePath(item));
		}
		changedFiles = uniqueSorted(valid);
	}
	for (const path of changedFiles) universe.add(path);

	// Snapshot file-set differences are also changes: they may reveal a newly
	// created file matching a previously empty glob or a removed old node.
	const oldFiles = new Set(oldSnapshot.files);
	const newFiles = new Set(newSnapshot.files);
	for (const path of oldFiles) {
		if (!newFiles.has(path)) changedFiles.push(path);
	}
	for (const path of newFiles) {
		if (!oldFiles.has(path)) changedFiles.push(path);
	}
	changedFiles = uniqueSorted(changedFiles);
	for (const path of changedFiles) universe.add(path);

	const configs = new Set(snapshots.flatMap((snapshot) => snapshot.configs));
	const fixtures = new Set(snapshots.flatMap((snapshot) => snapshot.fixtures));
	const generated = new Set(snapshots.flatMap((snapshot) => snapshot.generated));
	const unmodeled = new Set(snapshots.flatMap((snapshot) => snapshot.unmodeled));

	// Unknown document-extension fixtures and newly introduced paths that are
	// not explained by inventory or a known negative dependency are not
	// provably harmless: fail closed to the full uncached gate instead of
	// assuming the graph is complete.
	for (const file of changedFiles) {
		if (isDocPath(file) && isFixturePath(file) && !fixtures.has(file) && !unmodeled.has(file)) {
			fallbackReasons.push({ kind: "unmodeled-changed-input", path: file });
		}
	}
	const oldKnown = new Set([
		...oldSnapshot.files,
		...oldSnapshot.configs,
		...oldSnapshot.fixtures,
		...oldSnapshot.generated,
		...oldSnapshot.unmodeled,
	]);
	for (const edge of oldSnapshot.edges) {
		oldKnown.add(edge.from);
		oldKnown.add(edge.to);
	}
	const matchesNegative = (file) =>
		negativeDependencies.some((dependency) => matchGlob(dependency.pattern, file));
	for (const file of changedFiles) {
		if (isDocPath(file) && !isFixturePath(file)) continue;
		if (configs.has(file) || fixtures.has(file) || generated.has(file) || unmodeled.has(file)) {
			continue;
		}
		if (matchesNegative(file)) continue;
		if (oldKnown.has(file)) continue;
		fallbackReasons.push({ kind: "unmodeled-new-path", path: file });
	}

	const impacted = new Map();
	for (const file of changedFiles) {
		addImpact(impacted, file, { kind: "changed-file", file });
		if (configs.has(file)) addImpact(impacted, file, { kind: "changed-config", file });
		if (fixtures.has(file)) addImpact(impacted, file, { kind: "changed-fixture", file });
		if (generated.has(file)) addImpact(impacted, file, { kind: "changed-generated", file });
		if (unmodeled.has(file)) addImpact(impacted, file, { kind: "changed-unmodeled", file });
	}
	for (const file of oldFiles) {
		if (!newFiles.has(file)) {
			addImpact(impacted, file, {
				kind: "snapshot-file-only-in-old",
				snapshot: "old",
				file,
			});
		}
	}
	for (const file of newFiles) {
		if (!oldFiles.has(file)) {
			addImpact(impacted, file, {
				kind: "snapshot-file-only-in-new",
				snapshot: "new",
				file,
			});
		}
	}

	// Reverse fixed-point walk over both old and new graphs.
	let changed = true;
	while (changed) {
		changed = false;
		for (const snapshot of snapshots) {
			for (const edge of snapshot.edges) {
				if (!impacted.has(edge.to)) continue;
				const added = addImpact(impacted, edge.from, {
					kind: "graph-edge",
					snapshot: snapshot.name,
					from: edge.from,
					to: edge.to,
					edgeKind: edge.kind,
				});
				if (added) changed = true;
			}
		}
	}

	// Negative file/glob dependencies invalidate even when the glob matched
	// nothing in the old snapshot (for example, a newly created plugin file).
	for (const file of [...impacted.keys()].sort()) {
		for (const dependency of negativeDependencies) {
			if (!matchGlob(dependency.pattern, file)) continue;
			addImpact(impacted, file, {
				kind: "negative-dependency",
				id: dependency.id,
				pattern: dependency.pattern,
				source: dependency.source,
				file,
			});
		}
	}

	const rawTargets = raw.targets;
	const parsedTargets = [];
	if (rawTargets !== undefined) {
		if (!Array.isArray(rawTargets)) {
			fallbackReasons.push({ kind: "invalid-targets" });
		} else {
			for (const target of rawTargets) {
				if (
					!target ||
					typeof target !== "object" ||
					typeof target.id !== "string" ||
					!Array.isArray(target.files) ||
					target.files.some((file) => typeof file !== "string" || file.length === 0)
				) {
					fallbackReasons.push({
						kind: "invalid-target",
						targetId:
							target && typeof target.id === "string" ? target.id : null,
					});
					continue;
				}
				const files = uniqueSorted(target.files.map(normalizePath));
				for (const file of files) universe.add(file);
				parsedTargets.push({
					id: target.id,
					files,
					negativeDependencies: parseNegativeList(
						target.negativeDependencies,
						`target:${target.id}`,
						fallbackReasons,
					),
				});
			}
		}
	}

	const fallback = sortedReasons(fallbackReasons);
	const fallbackRequired = fallback.length > 0;
	const impactedFiles = [...impacted.keys()].sort();

	const inclusions = impactedFiles.map((file) =>
		proposalFields({ path: file, reasons: reasonsFor(impacted, file) }),
	);

	const exclusions = [];
	if (!fallbackRequired) {
		for (const path of [...universe].sort()) {
			if (impacted.has(path)) continue;
			exclusions.push(
				proposalFields({
					path,
					reasons: [
						{
							kind: "unaffected",
							file: path,
							detail:
								"not changed and not reachable from changed files in old or new graphs",
						},
					],
				}),
			);
		}
	}

	const targets = parsedTargets.map((target) => {
		if (fallbackRequired) {
			return proposalFields({
				id: target.id,
				decision: "full-fallback",
				reasons: fallback,
			});
		}
		const reasons = [];
		for (const file of target.files) {
			if (!impacted.has(file)) continue;
			for (const reason of reasonsFor(impacted, file)) {
				reasons.push({ ...reason, target: target.id });
			}
		}
		for (const dependency of target.negativeDependencies) {
			for (const file of impactedFiles) {
				if (!matchGlob(dependency.pattern, file)) continue;
				reasons.push({
					kind: "negative-dependency",
					target: target.id,
					id: dependency.id,
					pattern: dependency.pattern,
					file,
				});
			}
		}
		const sorted = sortedReasons(reasons);
		if (sorted.length > 0) {
			return proposalFields({
				id: target.id,
				decision: "include",
				reasons: sorted,
			});
		}
		return proposalFields({
			id: target.id,
			decision: "exclude",
			reasons: [
				{
					kind: "target-unaffected",
					target: target.id,
					detail:
						"no target file or negative dependency matched changed files in old or new closure",
				},
			],
		});
	});

	return {
		mode: "shadow-only",
		proposalOnly: true,
		executeFullUncached: true,
		reuseAuthorized: false,
		skipsExecution: false,
		cacheWrite: false,
		fallback: {
			required: fallbackRequired,
			target: fallbackRequired ? FULL_FALLBACK_TARGET : null,
			reasons: fallback,
		},
		changedFiles,
		impactedFiles,
		inclusions,
		exclusions,
		targets,
	};
}
