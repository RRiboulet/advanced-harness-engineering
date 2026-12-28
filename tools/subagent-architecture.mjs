#!/usr/bin/env node
/**
 * Repository-native architecture checks for `.pi/extensions/subagent/`.
 *
 * Rules (all include type-only edges and re-exports):
 *   - import-cycle: production files may not participate in an import cycle.
 *   - entry-point-import: production files may not import the extension entry
 *     point (`index.ts`).
 *   - forbidden-domain-edge: production imports must follow the domain graph.
 *   - direct-lifecycle-write: run-status writes are owned by the lifecycle
 *     service and plan/step-status writes by the planning domain.
 *
 * Every existing violation must be listed individually in the shrinking
 * migration baseline. New violations are rejected even when the total count
 * drops or stays the same; stale baseline entries are also rejected so the
 * baseline shrinks as violations disappear.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "..");
export const DEFAULT_EXTENSION_DIR = path.join(REPO_ROOT, ".pi/extensions/subagent");
export const DEFAULT_BASELINE_PATH = path.join(HERE, "subagent-architecture.baseline.json");

export const RULES = Object.freeze({
	CYCLE: "import-cycle",
	ENTRY_IMPORT: "entry-point-import",
	FORBIDDEN_EDGE: "forbidden-domain-edge",
	LIFECYCLE_WRITE: "direct-lifecycle-write",
});

const ENTRY_POINT = "index.ts";
const LIFECYCLE_STATUS_LITERALS = /\b(?:queued|running|completed|failed|cancelled|interrupted)\b/;

/**
 * Allowed internal domain imports. The entry point is special-cased by the
 * entry-point-import rule; composition files may import every lower layer.
 */
const ALLOWED_DOMAIN_IMPORTS = Object.freeze({
	contracts: new Set(["contracts"]),
	domain: new Set(["contracts", "domain"]),
	infrastructure: new Set(["contracts", "domain", "infrastructure"]),
	presentation: new Set(["contracts", "domain", "presentation"]),
	runtime: new Set(["contracts", "domain", "infrastructure", "runtime"]),
	adapters: new Set(["contracts", "domain", "presentation", "runtime", "adapters"]),
	composition: new Set([
		"contracts",
		"domain",
		"infrastructure",
		"presentation",
		"runtime",
		"adapters",
		"composition",
	]),
});

export function classifyModule(relPath) {
	const normalized = relPath.split(path.sep).join("/");
	const base = normalized.split("/").pop() ?? normalized;

	if (
		normalized === ENTRY_POINT ||
		normalized.startsWith("bootstrap/") ||
		normalized.startsWith("composition/") ||
		/^(?:bootstrap|composition|extension|register)(?:[-_.].*)?\.ts$/.test(base)
	) {
		return "composition";
	}
	if (
		normalized.startsWith("contracts/") ||
		/contract/.test(base) ||
		base === "types.ts" ||
		/-types\.ts$/.test(base)
	) {
		return "contracts";
	}
	if (
		normalized.startsWith("presentation/") ||
		normalized.startsWith("views/") ||
		["cards.ts", "inspector.ts", "widget.ts", "listview.ts", "tui-format.ts", "status.ts", "attach-cli.ts"].includes(base) ||
		/-(?:view|widget|card|cards|format|inspector)\.ts$/.test(base)
	) {
		return "presentation";
	}
	if (
		normalized.startsWith("adapters/") ||
		normalized.startsWith("tools/") ||
		/^tools?(?:[-_.].*)?\.ts$/.test(base) ||
		/adapter/.test(base) ||
		/^commands?(?:[-_.].*)?\.ts$/.test(base)
	) {
		return "adapters";
	}
	if (
		normalized.startsWith("rpc/") ||
		normalized.startsWith("persistence/") ||
		/^rpc(?:[-_.].*)?\.ts$/.test(base) ||
		/^(?:persist|persistence|storage|store)(?:[-_.].*)?\.ts$/.test(base)
	) {
		return "infrastructure";
	}
	if (
		normalized.startsWith("lifecycle/") ||
		normalized.startsWith("scheduling/") ||
		normalized.startsWith("runtime/") ||
		/^(?:lifecycle|schedul|queue|runtime|registry|waiter|notification)(?:[-_.].*)?\.ts$/.test(base)
	) {
		return "runtime";
	}
	if (
		normalized.startsWith("domain/") ||
		normalized.startsWith("planning/") ||
		/^(?:plan|worker-|handoff|report|usage|recovery|turn-budget|shell)(?:[-_.].*)?\.ts$/.test(base) ||
		base === "worker-authorization.ts" ||
		base === "worker-brief.ts"
	) {
		return "domain";
	}
	// Unrecognised new modules default to runtime: they may depend on lower
	// contracts/domain/infrastructure but not on presentation or adapters.
	return "runtime";
}

export function isLifecycleOwner(relPath) {
	const normalized = relPath.split(path.sep).join("/");
	const base = normalized.split("/").pop() ?? normalized;
	return normalized.startsWith("lifecycle/") || /^(?:run-)?lifecycle(?:[-_.][\w-]*)?\.ts$/.test(base);
}

export function isPlanningOwner(relPath) {
	const normalized = relPath.split(path.sep).join("/");
	const base = normalized.split("/").pop() ?? normalized;
	return (
		normalized.startsWith("planning/") ||
		normalized.startsWith("plan/") ||
		/^(?:run-)?plan(?:[-_.][\w-]*)?\.ts$/.test(base)
	);
}

// ---------------------------------------------------------------------------
// Source tokenizer: strips comments, understands strings/templates/regexes,
// and keeps line numbers so syntax-like text in literals is never mistaken for
// an import, re-export or assignment.
// ---------------------------------------------------------------------------

const REGEX_ALLOWED_KEYWORDS = new Set([
	"return",
	"case",
	"throw",
	"else",
	"do",
	"of",
	"in",
	"typeof",
	"instanceof",
	"delete",
	"void",
	"yield",
	"await",
	"new",
]);
const REGEX_ALLOWED_PUNCT = new Set(["(", "[", "{", ",", ";", ":", "=", "!", "?", "&", "|", "+", "-", "*", "%", "^", "~", "<", ">", "=>"]);
const MULTI_OPS = ["??=", "||=", "&&=", "===", "!==", "==", "!=", "=>", "...", "<=", ">=", "++", "--", "??", "?.", "&&", "||", "+=", "-=", "*=", "/="];

function isIdentStart(ch) {
	return /[A-Za-z_$]/.test(ch);
}
function isIdentPart(ch) {
	return /[A-Za-z0-9_$]/.test(ch);
}

function tokenize(source) {
	const tokens = [];
	let i = 0;
	let line = 1;
	let last = null;
	const allowRegex = () => {
		if (!last) return true;
		if (last.type === "punct") return REGEX_ALLOWED_PUNCT.has(last.value);
		if (last.type === "ident") return REGEX_ALLOWED_KEYWORDS.has(last.value);
		return false;
	};
	const push = (type, value, startLine, startIndex, endIndex) => {
		const token = { type, value, line: startLine, start: startIndex, end: endIndex };
		tokens.push(token);
		last = token;
		return token;
	};
	while (i < source.length) {
		const ch = source[i];
		if (ch === "\n") {
			line++;
			i++;
			continue;
		}
		if (ch === " " || ch === "\t" || ch === "\r") {
			i++;
			continue;
		}
		if (ch === "/" && source[i + 1] === "/") {
			i += 2;
			while (i < source.length && source[i] !== "\n") i++;
			continue;
		}
		if (ch === "/" && source[i + 1] === "*") {
			i += 2;
			while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
				if (source[i] === "\n") line++;
				i++;
			}
			i += 2;
			continue;
		}
		if (ch === '"' || ch === "'") {
			const quote = ch;
			const start = i;
			const startLine = line;
			i++;
			let value = "";
			while (i < source.length && source[i] !== quote) {
				if (source[i] === "\\") {
					value += source[i] ?? "";
					i++;
					if (i < source.length) {
						if (source[i] === "\n") line++;
						value += source[i] ?? "";
						i++;
					}
					continue;
				}
				if (source[i] === "\n") line++;
				value += source[i];
				i++;
			}
			i++;
			push("string", value, startLine, start, i);
			continue;
		}
		if (ch === "`") {
			const start = i;
			const startLine = line;
			i++;
			while (i < source.length) {
				if (source[i] === "\\") {
					i += 2;
					continue;
				}
				if (source[i] === "\n") line++;
				if (source[i] === "`") {
					i++;
					break;
				}
				i++;
			}
			push("template", source.slice(start, i), startLine, start, i);
			continue;
		}
		if (ch === "/" && allowRegex()) {
			const start = i;
			const startLine = line;
			i++;
			let inClass = false;
			while (i < source.length) {
				const c = source[i];
				if (c === "\\") {
					i += 2;
					continue;
				}
				if (c === "\n") {
					line++;
					break;
				}
				if (c === "[") inClass = true;
				else if (c === "]") inClass = false;
				else if (c === "/" && !inClass) {
					i++;
					while (i < source.length && /[a-z]/i.test(source[i])) i++;
					break;
				}
				i++;
			}
			push("regex", source.slice(start, i), startLine, start, i);
			continue;
		}
		if (isIdentStart(ch)) {
			const start = i;
			i++;
			while (i < source.length && isIdentPart(source[i])) i++;
			push("ident", source.slice(start, i), line, start, i);
			continue;
		}
		if (/[0-9]/.test(ch)) {
			const start = i;
			i++;
			while (i < source.length && /[0-9A-Za-z_.]/.test(source[i])) i++;
			push("number", source.slice(start, i), line, start, i);
			continue;
		}
		let op = null;
		for (const candidate of MULTI_OPS) {
			if (source.startsWith(candidate, i)) {
				op = candidate;
				break;
			}
		}
		if (!op) op = ch;
		const start = i;
		i += op.length;
		push("punct", op, line, start, i);
	}
	return tokens;
}

function extractModuleReferences(source) {
	const tokens = tokenize(source);
	const refs = [];
	let depth = 0;

	const scanToFrom = (startIndex) => {
		let j = startIndex;
		let braceDepth = 0;
		while (j < tokens.length) {
			const token = tokens[j];
			if (token.type === "punct") {
				if (token.value === "{") braceDepth++;
				else if (token.value === "}") braceDepth = Math.max(0, braceDepth - 1);
				else if (token.value === ";") return null;
			}
			if (
				token.type === "ident" &&
				braceDepth === 0 &&
				j > startIndex &&
				["function", "const", "let", "var", "class", "interface", "type", "enum", "namespace", "default"].includes(token.value)
			) {
				return null;
			}
			if (token.type === "ident" && token.value === "from" && braceDepth === 0) {
				const next = tokens[j + 1];
				if (next?.type === "string") {
					return { specifier: next.value, line: token.line };
				}
				return null;
			}
			j++;
		}
		return null;
	};

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		const prev = tokens[i - 1];
		if (token.type === "punct") {
			if (token.value === "{") depth++;
			else if (token.value === "}") depth = Math.max(0, depth - 1);
			continue;
		}
		if (token.type !== "ident" || prev?.value === ".") continue;

		if (token.value === "import") {
			const next = tokens[i + 1];
			if (next?.type === "punct" && next.value === "(") {
				const specToken = tokens[i + 2];
				if (specToken?.type === "string") {
					refs.push({ specifier: specToken.value, kind: "dynamic-import", typeOnly: false, line: token.line });
				}
				continue;
			}
			if (next?.type === "string") {
				refs.push({ specifier: next.value, kind: "side-effect-import", typeOnly: false, line: token.line });
				continue;
			}
			if (depth !== 0) continue;
			let j = i + 1;
			let typeOnly = false;
			if (tokens[j]?.type === "ident" && tokens[j].value === "type" && tokens[j + 1]?.value !== "from") {
				typeOnly = true;
				j++;
			}
			const found = scanToFrom(j);
			if (found) {
				refs.push({ specifier: found.specifier, kind: "import", typeOnly, line: token.line });
				i = j;
			}
			continue;
		}

		if (token.value === "export" && depth === 0) {
			let j = i + 1;
			let typeOnly = false;
			const next = tokens[j];
			if (next?.type === "ident" && next.value === "type" && (tokens[j + 1]?.value === "{" || tokens[j + 1]?.value === "*")) {
				typeOnly = true;
				j++;
			}
			const clauseStart = tokens[j];
			if (!(clauseStart?.type === "punct" && (clauseStart.value === "{" || clauseStart.value === "*"))) {
				continue;
			}
			let braceDepth = 0;
			let k = j;
			while (k < tokens.length) {
				const t = tokens[k];
				if (t.type === "punct") {
					if (t.value === "{") braceDepth++;
					else if (t.value === "}") braceDepth = Math.max(0, braceDepth - 1);
					else if (t.value === ";") break;
				}
				if (braceDepth === 0 && t.type === "ident" && t.value === "from" && tokens[k + 1]?.type === "string") {
					refs.push({
						specifier: tokens[k + 1].value,
						kind: "re-export",
						typeOnly,
						line: token.line,
					});
					i = k;
					break;
				}
				k++;
				if (k - j > 400) break;
			}
		}
	}
	return refs;
}

// ---------------------------------------------------------------------------
// File discovery and graph construction
// ---------------------------------------------------------------------------

function walkProductionFiles(root) {
	const files = [];
	const visit = (dir, relDir) => {
		let entries;
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (entry.name === "test" || entry.name === "node_modules" || entry.name === "fixtures") continue;
				visit(path.join(dir, entry.name), rel);
			} else if (
				entry.isFile() &&
				entry.name.endsWith(".ts") &&
				!entry.name.endsWith(".test.ts") &&
				!entry.name.endsWith(".d.ts")
			) {
				files.push(rel);
			}
		}
	};
	visit(root, "");
	return files.sort();
}

function normalizeRel(extensionDir, absolutePath) {
	const rel = path.relative(extensionDir, absolutePath).split(path.sep).join("/");
	return rel.startsWith("..") ? null : rel;
}

function resolveRelative(extensionDir, fromRel, specifier, fileSet) {
	if (!specifier.startsWith("./") && !specifier.startsWith("../")) return null;
	const baseAbs = path.resolve(extensionDir, path.dirname(fromRel), specifier);
	const candidates = [baseAbs];
	if (!path.extname(baseAbs)) {
		candidates.push(`${baseAbs}.ts`, path.join(baseAbs, "index.ts"));
	}
	for (const candidate of candidates) {
		const rel = normalizeRel(extensionDir, candidate);
		if (rel && fileSet.has(rel)) return rel;
	}
	return null;
}

function buildGraph(extensionDir) {
	const files = walkProductionFiles(extensionDir);
	const fileSet = new Set(files);
	const edgeMap = new Map();
	const externalRefs = [];

	for (const file of files) {
		const source = fs.readFileSync(path.join(extensionDir, file), "utf8");
		const refs = extractModuleReferences(source);
		for (const ref of refs) {
			const target = resolveRelative(extensionDir, file, ref.specifier, fileSet);
			if (!target) {
				if (ref.specifier.startsWith(".")) {
					externalRefs.push({ from: file, specifier: ref.specifier, line: ref.line });
				}
				continue;
			}
			const key = `${file}\u0000${target}`;
			let edge = edgeMap.get(key);
			if (!edge) {
				edge = { from: file, to: target, kinds: new Set(), typeOnly: true, lines: new Set(), specifiers: new Set() };
				edgeMap.set(key, edge);
			}
			edge.kinds.add(ref.kind);
			edge.typeOnly = edge.typeOnly && ref.typeOnly;
			edge.lines.add(ref.line);
			edge.specifiers.add(ref.specifier);
		}
	}

	const edges = [...edgeMap.values()].map((edge) => ({
		from: edge.from,
		to: edge.to,
		kinds: [...edge.kinds].sort(),
		typeOnly: edge.typeOnly,
		lines: [...edge.lines].sort((a, b) => a - b),
	}));
	edges.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
	return { files, edges, externalRefs };
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

function stronglyConnectedComponents(nodes, edges) {
	const adjacency = new Map(nodes.map((node) => [node, []]));
	for (const edge of edges) adjacency.get(edge.from)?.push(edge.to);
	let index = 0;
	const indices = new Map();
	const low = new Map();
	const stack = [];
	const onStack = new Set();
	const components = [];
	const strongConnect = (node) => {
		indices.set(node, index);
		low.set(node, index);
		index++;
		stack.push(node);
		onStack.add(node);
		for (const next of adjacency.get(node) ?? []) {
			if (!indices.has(next)) {
				strongConnect(next);
				low.set(node, Math.min(low.get(node), low.get(next)));
			} else if (onStack.has(next)) {
				low.set(node, Math.min(low.get(node), indices.get(next)));
			}
		}
		if (low.get(node) === indices.get(node)) {
			const component = [];
			while (true) {
				const member = stack.pop();
				onStack.delete(member);
				component.push(member);
				if (member === node) break;
			}
			components.push(component.sort());
		}
	};
	for (const node of nodes) {
		if (!indices.has(node)) strongConnect(node);
	}
	return components;
}

function findPath(from, to, adjacency) {
	if (from === to) return [from];
	const queue = [[from]];
	const seen = new Set([from]);
	while (queue.length > 0) {
		const pathNodes = queue.shift();
		const current = pathNodes[pathNodes.length - 1];
		for (const next of adjacency.get(current) ?? []) {
			if (next === to) return [...pathNodes, next];
			if (!seen.has(next)) {
				seen.add(next);
				queue.push([...pathNodes, next]);
			}
		}
	}
	return null;
}

function findImportCycles(files, edges) {
	const violations = [];
	const components = stronglyConnectedComponents(files, edges);
	const componentIndex = new Map();
	components.forEach((component, i) => {
		for (const file of component) componentIndex.set(file, i);
	});
	const adjacency = new Map(files.map((file) => [file, []]));
	for (const edge of edges) adjacency.get(edge.from)?.push(edge.to);
	for (const edge of edges) {
		const sameComponent = componentIndex.get(edge.from) === componentIndex.get(edge.to);
		if (!sameComponent) continue;
		const selfLoop = edge.from === edge.to;
		const component = components[componentIndex.get(edge.from)];
		if (!selfLoop && (!component || component.length <= 1)) continue;
		const backPath = findPath(edge.to, edge.from, adjacency);
		if (!selfLoop && !backPath) continue;
		const cycleNodes = selfLoop ? [edge.from, edge.from] : [edge.from, ...backPath];
		const edgeNote = edge.typeOnly ? " (type-only edge)" : ` (${edge.kinds.join(", ")} edge)`;
		violations.push({
			rule: RULES.CYCLE,
			key: `${RULES.CYCLE}|${edge.from}|${edge.to}`,
			file: edge.from,
			target: edge.to,
			line: edge.lines[0],
			detail: `cycle: ${cycleNodes.join(" -> ")}${edgeNote}`,
			cycle: cycleNodes,
			typeOnly: edge.typeOnly,
		});
	}
	return violations;
}

function findEntryPointImports(edges) {
	const violations = [];
	for (const edge of edges) {
		if (edge.to !== ENTRY_POINT) continue;
		if (edge.from === ENTRY_POINT) continue;
		violations.push({
			rule: RULES.ENTRY_IMPORT,
			key: `${RULES.ENTRY_IMPORT}|${edge.from}|${edge.to}`,
			file: edge.from,
			target: edge.to,
			line: edge.lines[0],
			detail: `${edge.from} -> ${edge.to} (${edge.kinds.join(", ")}${edge.typeOnly ? ", type-only" : ""})`,
		});
	}
	return violations;
}

function findForbiddenDomainEdges(edges) {
	const violations = [];
	for (const edge of edges) {
		if (edge.to === ENTRY_POINT) continue; // owned by entry-point-import
		const fromDomain = classifyModule(edge.from);
		const toDomain = classifyModule(edge.to);
		const allowed = ALLOWED_DOMAIN_IMPORTS[fromDomain];
		if (!allowed || allowed.has(toDomain)) continue;
		violations.push({
			rule: RULES.FORBIDDEN_EDGE,
			key: `${RULES.FORBIDDEN_EDGE}|${edge.from}|${edge.to}|${fromDomain}->${toDomain}`,
			file: edge.from,
			target: edge.to,
			line: edge.lines[0],
			detail: `${edge.from} [${fromDomain}] -> ${edge.to} [${toDomain}] is not an allowed domain edge`,
			fromDomain,
			toDomain,
		});
	}
	return violations;
}

const IGNORED_RECEIVER_NAMES = /^(?:entry|runningEntry|transcript|transcriptEntry|tool|toolEntry|ui|prompt|notification|command|result|childResult|report)$/i;
const PLANNING_RECEIVER_NAMES = /^(?:plan|step|planRecord|stepRecord|planState|stepState|planStep)$/i;

function normalizeWhitespace(text) {
	return text.replace(/\s+/g, " ").trim();
}

function findLifecycleWrites(files, extensionDir) {
	const rawViolations = [];
	for (const file of files) {
		const source = fs.readFileSync(path.join(extensionDir, file), "utf8");
		const tokens = tokenize(source);
		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i];
			let receiver = null;
			let statusTokenIndex = null;
			if (
				token.type === "ident" &&
				tokens[i + 1]?.type === "punct" &&
				tokens[i + 1].value === "." &&
				tokens[i + 2]?.type === "ident" &&
				tokens[i + 2].value === "status"
			) {
				receiver = token.value;
				statusTokenIndex = i + 2;
			} else if (
				token.type === "ident" &&
				tokens[i + 1]?.type === "punct" &&
				tokens[i + 1].value === "[" &&
				tokens[i + 2]?.type === "string" &&
				tokens[i + 2].value === "status" &&
				tokens[i + 3]?.type === "punct" &&
				tokens[i + 3].value === "]"
			) {
				receiver = token.value;
				statusTokenIndex = i + 3;
			}
			if (!receiver || statusTokenIndex === null) continue;
			if (IGNORED_RECEIVER_NAMES.test(receiver)) continue;
			const op = tokens[statusTokenIndex + 1];
			if (!op || op.type !== "punct" || !["=", "??=", "||=", "&&="].includes(op.value)) continue;
			const lineNumber = token.line;
			const lineEnd = source.indexOf("\n", op.end);
			const afterOp = source.slice(op.end, lineEnd === -1 ? source.length : lineEnd);
			const rhs = normalizeWhitespace(afterOp.replace(/;\s*$/, ""));
			if (!LIFECYCLE_STATUS_LITERALS.test(rhs)) continue;
			const planningReceiver = PLANNING_RECEIVER_NAMES.test(receiver);
			const ownerKind = planningReceiver ? "planning" : "lifecycle";
			const ownerAllowed = planningReceiver ? isPlanningOwner(file) : isLifecycleOwner(file);
			if (ownerAllowed) continue;
			const owner = planningReceiver ? "planning domain (plan.ts / planning/*)" : "lifecycle service (lifecycle.ts / lifecycle/*)";
			rawViolations.push({
				rule: RULES.LIFECYCLE_WRITE,
				baseKey: `${RULES.LIFECYCLE_WRITE}|${file}|${ownerKind}|${receiver}.status = ${rhs}`,
				file,
				line: lineNumber,
				detail: `direct ${ownerKind} write outside ${owner}: line ${lineNumber}: ${receiver}.status = ${rhs}`,
			});
		}
	}
	rawViolations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
	const counts = new Map();
	return rawViolations.map((violation) => {
		const count = (counts.get(violation.baseKey) ?? 0) + 1;
		counts.set(violation.baseKey, count);
		const key = count === 1 ? violation.baseKey : `${violation.baseKey}#${count}`;
		return {
			rule: violation.rule,
			key,
			file: violation.file,
			line: violation.line,
			detail: violation.detail,
		};
	});
}

// ---------------------------------------------------------------------------
// Baseline and reporting
// ---------------------------------------------------------------------------

function loadBaseline(options) {
	if (Array.isArray(options.baseline)) {
		return { entries: options.baseline, errors: [] };
	}
	if (options.baseline && typeof options.baseline === "object") {
		return { entries: options.baseline.entries ?? [], errors: [] };
	}
	if (options.baseline === null) return { entries: [], errors: [] };
	const baselinePath = options.baselinePath ?? DEFAULT_BASELINE_PATH;
	let raw;
	try {
		raw = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
	} catch (error) {
		return {
			entries: [],
			errors: [`could not read baseline ${baselinePath}: ${error instanceof Error ? error.message : String(error)}`],
		};
	}
	if (!raw || typeof raw !== "object" || !Array.isArray(raw.entries)) {
		return { entries: [], errors: [`baseline ${baselinePath} must be an object with an entries array`] };
	}
	return { entries: raw.entries, errors: [] };
}

function normalizeBaselineEntries(input) {
	const errors = [];
	const entries = [];
	for (const raw of input) {
		if (typeof raw === "string") {
			entries.push({ key: raw });
			continue;
		}
		if (!raw || typeof raw !== "object" || typeof raw.key !== "string" || !raw.key) {
			errors.push(`invalid baseline entry: ${JSON.stringify(raw)}`);
			continue;
		}
		entries.push(raw);
	}
	return { entries, errors };
}

function formatReport(result) {
	const lines = [];
	lines.push("Subagent architecture check");
	lines.push(`Extension: ${result.extensionDir}`);
	lines.push(`Production files: ${result.files.length}`);
	lines.push(`Internal edges: ${result.edges.length}`);
	for (const edge of result.edges) {
		const kind = edge.kinds.join("+");
		const typeNote = edge.typeOnly ? ", type-only" : "";
		lines.push(`  ${edge.from} -> ${edge.to} [${kind}${typeNote}] (line ${edge.lines.join(",")})`);
	}
	lines.push(`Current violations: ${result.violations.length}`);
	for (const violation of result.violations) {
		const marker = result.baselineKeys.has(violation.key) ? "baseline" : "NEW";
		lines.push(`  [${marker}] ${violation.rule} ${violation.file}${violation.line ? `:${violation.line}` : ""} — ${violation.detail}`);
	}
	lines.push(`Baseline entries: ${result.baselineEntries.length}`);
	for (const entry of result.baselineEntries) {
		const current = result.violationKeys.has(entry.key);
		const marker = current ? "ok" : "STALE";
		lines.push(`  [${marker}] ${entry.rule ?? entry.key} ${entry.location ?? entry.file ?? ""} — ${entry.description ?? entry.key}`);
	}
	if (result.newViolations.length > 0) {
		lines.push("New violations (not allowed by baseline):");
		for (const violation of result.newViolations) {
			lines.push(`  ${violation.rule} ${violation.file}${violation.line ? `:${violation.line}` : ""} — ${violation.detail}`);
		}
	}
	if (result.staleBaselineEntries.length > 0) {
		lines.push("Stale baseline entries (violation disappeared; remove from baseline):");
		for (const entry of result.staleBaselineEntries) {
			lines.push(`  ${entry.rule ?? entry.key} ${entry.location ?? entry.file ?? ""} — ${entry.description ?? entry.key}`);
		}
	}
	for (const error of [...result.baselineErrors, ...result.duplicateBaselineKeys.map((key) => `duplicate baseline key: ${key}`)]) {
		lines.push(`Baseline error: ${error}`);
	}
	lines.push(result.ok ? "Result: PASS" : "Result: FAIL");
	return lines.join("\n");
}

export function checkSubagentArchitecture(options = {}) {
	const extensionDir = path.resolve(options.extensionDir ?? DEFAULT_EXTENSION_DIR);
	const graph = buildGraph(extensionDir);
	const violations = [
		...findImportCycles(graph.files, graph.edges),
		...findEntryPointImports(graph.edges),
		...findForbiddenDomainEdges(graph.edges),
		...findLifecycleWrites(graph.files, extensionDir),
	].sort((a, b) => a.rule.localeCompare(b.rule) || a.file.localeCompare(b.file) || a.key.localeCompare(b.key));

	const baselineLoaded = loadBaseline(options);
	const normalized = normalizeBaselineEntries(baselineLoaded.entries);
	const baselineErrors = [...baselineLoaded.errors, ...normalized.errors];
	const baselineEntries = normalized.entries;
	const baselineMap = new Map();
	const duplicateBaselineKeys = [];
	for (const entry of baselineEntries) {
		if (baselineMap.has(entry.key)) {
			if (!duplicateBaselineKeys.includes(entry.key)) duplicateBaselineKeys.push(entry.key);
		} else {
			baselineMap.set(entry.key, entry);
		}
	}
	const violationKeys = new Set(violations.map((violation) => violation.key));
	const newViolations = violations.filter((violation) => !baselineMap.has(violation.key));
	const staleBaselineEntries = baselineEntries.filter((entry) => !violationKeys.has(entry.key));
	const result = {
		ok: newViolations.length === 0 && staleBaselineEntries.length === 0 && duplicateBaselineKeys.length === 0 && baselineErrors.length === 0,
		extensionDir,
		files: graph.files,
		edges: graph.edges,
		externalRefs: graph.externalRefs,
		violations,
		violationKeys,
		baselineEntries,
		baselineKeys: new Set(baselineEntries.map((entry) => entry.key)),
		newViolations,
		staleBaselineEntries,
		duplicateBaselineKeys,
		baselineErrors,
	};
	result.report = formatReport(result);
	return result;
}

function parseArgs(argv) {
	const options = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--json") options.json = true;
		else if (arg === "--no-baseline") options.baseline = null;
		else if (arg === "--extension-dir") options.extensionDir = argv[++i];
		else if (arg === "--baseline") options.baselinePath = argv[++i];
		else if (arg === "--help" || arg === "-h") options.help = true;
		else throw new Error(`unknown argument: ${arg}`);
	}
	return options;
}

function isMain() {
	return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isMain()) {
	let options;
	try {
		options = parseArgs(process.argv.slice(2));
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(2);
	}
	if (options.help) {
		console.log("Usage: node tools/subagent-architecture.mjs [--json] [--extension-dir <dir>] [--baseline <file>] [--no-baseline]");
		process.exit(0);
	}
	const result = checkSubagentArchitecture(options);
	if (options.json) {
		console.log(
			JSON.stringify(
				{
					ok: result.ok,
					extensionDir: result.extensionDir,
					files: result.files,
					edges: result.edges,
					violations: result.violations,
					baselineEntries: result.baselineEntries,
					newViolations: result.newViolations,
					staleBaselineEntries: result.staleBaselineEntries,
					duplicateBaselineKeys: result.duplicateBaselineKeys,
					baselineErrors: result.baselineErrors,
				},
				null,
				2,
			),
		);
	} else {
		console.log(result.report);
	}
	process.exit(result.ok ? 0 : 1);
}
