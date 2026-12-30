// Wave 4 integration adapter: combine real repository changes and the real
// launcher plan with the conservative closure and per-group shadow modules.
//
// Public API:
//   computeShadowImpact({ cwd, base?, args? | testArgs? | groups? | plan?,
//     oldGraph?, newGraph?, changedFiles?, configs?, fixtures?, generated?,
//     unmodeled?, negativeDependencies?, security?, execution?,
//     baselineFingerprints?, maxFiles?, maxBytes? })
//   security.environment must carry keyed HMAC-SHA256 digests, not raw maps.
//
// The adapter only reads bounded local files and runs read-only Git queries;
// it never executes candidate code, never fabricates security inputs, never
// writes cache/receipts, and never authorizes reuse. Unknown or incomplete
// inputs route to the full uncached gate with sanitized reasons.

import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import * as nodeModule from "node:module";
import path from "node:path";

import { TEST_DIR, parseCanonicalWrapper, planTestRun } from "./run-subagent-tests.mjs";
import {
	FULL_FALLBACK_TARGET,
	computeShadowClosure,
	matchGlob,
} from "./shadow-closure.mjs";
import { computeShadowGroups } from "./shadow-groups.mjs";

export { FULL_FALLBACK_TARGET };
export const SHADOW_IMPACT_SCHEMA_VERSION = 1;

const DEFAULT_MAX_FILES = 2000;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const GIT_SAFE_ARGS = [
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"diff.external=",
	"--no-optional-locks",
];
const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const RESOLVE_EXTENSIONS = [...CODE_EXTENSIONS, ".json"].sort();
const CONFIG_EXTENSIONS = new Set([".json", ".yaml", ".yml", ".toml"]);
const DOC_EXTENSIONS = new Set([".md", ".mdx", ".txt"]);
const CONFIG_BASENAMES = new Set([".gitignore", ".npmrc", "package.json", "tsconfig.json"]);
const NODE_BUILTIN_MODULES = new Set();
for (const name of nodeModule.builtinModules ?? []) {
	NODE_BUILTIN_MODULES.add(name);
	NODE_BUILTIN_MODULES.add(`node:${name}`);
}

function isNodeBuiltin(specifier) {
	if (typeof nodeModule.isBuiltin === "function") return nodeModule.isBuiltin(specifier);
	return NODE_BUILTIN_MODULES.has(specifier);
}

function isPlainObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareText(a, b) {
	return a < b ? -1 : a > b ? 1 : 0;
}

function normalizePath(value) {
	let result = String(value).replaceAll("\\", "/").replace(/\/+/g, "/");
	while (result.startsWith("./")) result = result.slice(2);
	return result;
}

function safeRelativePath(value) {
	if (typeof value !== "string" || value.length === 0) return null;
	if (/[\0\r\n]/.test(value)) return null;
	const normalized = normalizePath(value);
	if (
		!normalized ||
		normalized.startsWith("/") ||
		normalized === ".." ||
		normalized.startsWith("../")
	) {
		return null;
	}
	const posix = path.posix.normalize(normalized);
	if (!posix || posix === "." || posix === ".." || posix.startsWith("../")) return null;
	return posix;
}

function uniqueSorted(values) {
	return [...new Set(values)].sort(compareText);
}

function canonicalJson(value) {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object") {
		const keys = Object.keys(value)
			.filter((key) => value[key] !== undefined)
			.sort(compareText);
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
	return [...byKey.keys()].sort(compareText).map((key) => byKey.get(key));
}

function extensionOf(file) {
	return path.posix.extname(file).toLowerCase();
}

function isCodeFile(file) {
	return CODE_EXTENSIONS.has(extensionOf(file));
}

function isDocFile(file) {
	return DOC_EXTENSIONS.has(extensionOf(file));
}

function isConfigFile(file) {
	const base = path.posix.basename(file);
	return CONFIG_BASENAMES.has(base) || CONFIG_EXTENSIONS.has(extensionOf(file));
}

function runGit(cwd, args, { maxBuffer = 16 * 1024 * 1024 } = {}) {
	const result = spawnSync("git", [...GIT_SAFE_ARGS, ...args], {
		cwd,
		encoding: "buffer",
		maxBuffer,
		stdio: ["ignore", "pipe", "ignore"],
	});
	if (result.error || result.status !== 0) return { ok: false };
	return { ok: true, stdout: result.stdout };
}

function parseNameStatus(buffer) {
	const parts = buffer.toString("utf8").split("\0");
	if (parts.at(-1) === "") parts.pop();
	if (parts.length % 2 !== 0) return null;
	const entries = [];
	for (let index = 0; index < parts.length; index += 2) {
		const status = parts[index];
		const file = safeRelativePath(parts[index + 1]);
		if (!status || !file) return null;
		entries.push({ status: status[0], path: file });
	}
	return entries.sort((a, b) => compareText(a.path, b.path) || compareText(a.status, b.status));
}

function parseNulPaths(buffer) {
	const parts = buffer.toString("utf8").split("\0");
	if (parts.at(-1) === "") parts.pop();
	const paths = [];
	for (const raw of parts) {
		const file = safeRelativePath(raw);
		if (!file) return null;
		paths.push(file);
	}
	return uniqueSorted(paths);
}

function collectGitChanges(cwd, base, maxTreeEntries) {
	const rootResult = runGit(cwd, ["rev-parse", "--show-toplevel"]);
	if (!rootResult.ok) return { ok: false, reason: { kind: "git-unavailable" } };
	const root = rootResult.stdout.toString("utf8").trim();
	if (!root) return { ok: false, reason: { kind: "git-unavailable" } };
	const baseArg = typeof base === "string" ? base.trim() : "";
	if (!baseArg || baseArg.startsWith("-")) {
		return { ok: false, reason: { kind: "invalid-base" } };
	}
	const baseResult = runGit(root, ["rev-parse", "--verify", `${baseArg}^{commit}`]);
	if (!baseResult.ok) return { ok: false, reason: { kind: "base-unavailable" } };
	const baseSha = baseResult.stdout.toString("utf8").trim();
	if (!baseSha) return { ok: false, reason: { kind: "base-unavailable" } };

	const diffResult = runGit(root, [
		"diff",
		"--name-status",
		"-z",
		"--no-renames",
		baseSha,
		"--",
	]);
	if (!diffResult.ok) return { ok: false, reason: { kind: "git-diff-failed" } };
	const tracked = parseNameStatus(diffResult.stdout);
	if (!tracked) return { ok: false, reason: { kind: "git-diff-unparseable" } };

	const untrackedResult = runGit(root, [
		"ls-files",
		"--others",
		"--exclude-standard",
		"-z",
	]);
	if (!untrackedResult.ok) return { ok: false, reason: { kind: "git-untracked-failed" } };
	const untracked = parseNulPaths(untrackedResult.stdout);
	if (!untracked) return { ok: false, reason: { kind: "git-untracked-unparseable" } };

	const treeResult = runGit(root, ["ls-tree", "-r", "-z", "--name-only", baseSha]);
	if (!treeResult.ok) return { ok: false, reason: { kind: "git-tree-failed" } };
	const oldFiles = parseNulPaths(treeResult.stdout);
	if (!oldFiles) return { ok: false, reason: { kind: "git-tree-unparseable" } };
	if (oldFiles.length > maxTreeEntries) {
		return { ok: false, reason: { kind: "file-list-limit", limit: maxTreeEntries } };
	}

	const changedFiles = uniqueSorted([...tracked.map((entry) => entry.path), ...untracked]);
	return {
		ok: true,
		root,
		base: baseSha,
		oldPaths: new Set(oldFiles),
		tracked,
		untracked,
		deleted: tracked.filter((entry) => entry.status === "D").map((entry) => entry.path),
		changedFiles,
	};
}

function normalizeInventory(options) {
	const list = (raw) => {
		if (!Array.isArray(raw)) return [];
		const out = [];
		for (const item of raw) {
			if (isPlainObject(item) && typeof item.path === "string") {
				const safe = safeRelativePath(item.path);
				if (safe) out.push(safe);
			} else {
				const safe = safeRelativePath(item);
				if (safe) out.push(safe);
			}
		}
		return uniqueSorted(out);
	};
	return {
		configs: list(options.configs),
		fixtures: list(options.fixtures),
		generated: list(options.generated),
		unmodeled: list(options.unmodeled),
		negativeDependencies: Array.isArray(options.negativeDependencies)
			? options.negativeDependencies
			: [],
	};
}

function isFixturePath(file) {
	return file.startsWith("fixtures/") || file.includes("/fixtures/");
}

function negativePatterns(raw) {
	const out = [];
	if (!Array.isArray(raw)) return out;
	for (const item of raw) {
		const pattern =
			typeof item === "string"
				? item
				: isPlainObject(item)
					? (item.pattern ?? item.glob ?? item.path)
					: null;
		if (typeof pattern === "string" && pattern.length > 0) out.push(pattern);
	}
	return out;
}

function classifyGitChanges(changedFiles, inventory, reasons) {
	for (const file of changedFiles) {
		const fixture = isFixturePath(file);
		if (isDocFile(file)) {
			// Unrelated documentation is harmless, but document-shaped fixture
			// inputs are not provably unreachable unless explicitly declared.
			if (fixture) {
				if (inventory.fixtures.includes(file)) continue;
				if (!inventory.unmodeled.includes(file)) inventory.unmodeled.push(file);
				reasons.push({ kind: "unmodeled-changed-input", path: file });
			}
			continue;
		}
		if (isCodeFile(file)) continue;
		if (isConfigFile(file)) {
			const target = fixture ? inventory.fixtures : inventory.configs;
			if (!target.includes(file)) target.push(file);
			continue;
		}
		if (!inventory.unmodeled.includes(file)) inventory.unmodeled.push(file);
		reasons.push({ kind: "unmodeled-changed-input", path: file });
	}
	inventory.configs.sort(compareText);
	inventory.fixtures.sort(compareText);
	inventory.unmodeled.sort(compareText);
}

function classifyNewPaths({ changedFiles, oldPaths, inventory, negatives, reasons }) {
	const known = new Set([
		...inventory.configs,
		...inventory.fixtures,
		...inventory.generated,
		...inventory.unmodeled,
	]);
	for (const file of changedFiles) {
		if (oldPaths.has(file)) continue;
		if (known.has(file)) continue;
		if (negatives.some((pattern) => matchGlob(pattern, file))) continue;
		if (!inventory.unmodeled.includes(file)) inventory.unmodeled.push(file);
		reasons.push({ kind: "unmodeled-new-path", path: file });
	}
	inventory.unmodeled.sort(compareText);
}

function normalizeBounds(options, reasons) {
	const read = (raw, fallback, name) => {
		if (raw === undefined) return fallback;
		if (!Number.isInteger(raw) || raw <= 0) {
			reasons.push({ kind: "invalid-bounds", field: name });
			return fallback;
		}
		return raw;
	};
	return {
		maxFiles: read(options.maxFiles, DEFAULT_MAX_FILES, "maxFiles"),
		maxBytes: read(options.maxBytes, DEFAULT_MAX_BYTES, "maxBytes"),
	};
}

function resolvePlan({ options, cwd, root }) {
	if (options.plan !== undefined) {
		if (
			!isPlainObject(options.plan) ||
			!Array.isArray(options.plan.grouped) ||
			!Array.isArray(options.plan.isolated)
		) {
			return { ok: false, reason: { kind: "launcher-plan-unavailable" } };
		}
		return { ok: true, plan: options.plan };
	}
	let args = Array.isArray(options.args) ? options.args : options.testArgs;
	if (args === undefined) {
		try {
			const testDirAbs = path.join(root, TEST_DIR);
			args = fs
				.readdirSync(testDirAbs)
				.filter((name) => name.endsWith(".test.ts"))
				.sort(compareText)
				.map((name) => path.posix.join(TEST_DIR, name));
		} catch {
			args = [];
		}
	}
	if (!Array.isArray(args)) return { ok: false, reason: { kind: "launcher-plan-unavailable" } };
	args = args.map((arg) => {
		if (typeof arg !== "string" || path.isAbsolute(arg) || root === cwd) return arg;
		return path.resolve(cwd, arg);
	});
	try {
		const plan = planTestRun({ args, repoRoot: root, groups: options.groups });
		return { ok: true, plan };
	} catch {
		return { ok: false, reason: { kind: "launcher-plan-unavailable" } };
	}
}

function planFiles(plan, root) {
	if (!plan || !Array.isArray(plan.grouped) || !Array.isArray(plan.isolated)) return [];
	const out = [];
	const add = (file) => {
		if (typeof file !== "string" || !file) return;
		const rel = path.isAbsolute(file) ? path.relative(root, file) : file;
		const safe = safeRelativePath(rel);
		if (safe) out.push(safe);
	};
	for (const group of plan.grouped) {
		if (group && Array.isArray(group.files)) group.files.forEach(add);
	}
	plan.isolated.forEach(add);
	return uniqueSorted(out);
}

// Bounded, relative-path launcher plan summary for the shadow report. Absolute
// paths and unsafe entries are omitted rather than leaked.
function summarizeLauncherPlan(plan, root) {
	if (!plan || !Array.isArray(plan.grouped) || !Array.isArray(plan.isolated)) return null;
	const relative = (file) => {
		if (typeof file !== "string" || !file) return null;
		const rel = path.isAbsolute(file) ? path.relative(root, file) : file;
		return safeRelativePath(rel);
	};
	const grouped = [];
	for (const group of plan.grouped) {
		if (!group || typeof group.name !== "string" || !Array.isArray(group.files)) continue;
		grouped.push({
			name: group.name,
			files: group.files
				.map(relative)
				.filter((file) => typeof file === "string")
				.sort(compareText),
		});
	}
	const isolated = plan.isolated
		.map(relative)
		.filter((file) => typeof file === "string")
		.sort(compareText);
	return {
		grouped,
		isolated,
		inputCount: Number.isInteger(plan.inputCount) ? plan.inputCount : null,
	};
}

function makeNewReader(root) {
	return {
		hasFile(rel) {
			try {
				return fs.lstatSync(path.join(root, rel)).isFile();
			} catch {
				return false;
			}
		},
		read(rel, maxBytes) {
			const abs = path.join(root, rel);
			let stat;
			try {
				stat = fs.lstatSync(abs);
			} catch {
				return { missing: true };
			}
			if (stat.isSymbolicLink()) {
				return { error: { kind: "symlink-input", path: rel } };
			}
			if (!stat.isFile()) return { missing: true };
			if (stat.size > maxBytes) {
				return { error: { kind: "scan-byte-limit", path: rel } };
			}
			try {
				const buffer = fs.readFileSync(abs);
				if (buffer.length > maxBytes) {
					return { error: { kind: "scan-byte-limit", path: rel } };
				}
				return { content: buffer.toString("utf8"), bytes: buffer.length };
			} catch {
				return { error: { kind: "unreadable-input", path: rel } };
			}
		},
	};
}

function makeOldReader(root, base, oldPaths) {
	const cache = new Map();
	return {
		hasFile(rel) {
			return oldPaths.has(rel);
		},
		read(rel, maxBytes) {
			if (cache.has(rel)) return cache.get(rel);
			if (!oldPaths.has(rel)) {
				const missing = { missing: true };
				cache.set(rel, missing);
				return missing;
			}
			const result = runGit(
				root,
				["cat-file", "blob", `${base}:${rel}`],
				{ maxBuffer: maxBytes + 1 },
			);
			let value;
			if (!result.ok) {
				value = { error: { kind: "unreadable-old-input", path: rel } };
			} else if (result.stdout.length > maxBytes) {
				value = { error: { kind: "scan-byte-limit", path: rel } };
			} else {
				value = { content: result.stdout.toString("utf8"), bytes: result.stdout.length };
			}
			cache.set(rel, value);
			return value;
		},
	};
}

const RUNTIME_STRIP_TYPES =
	typeof nodeModule.stripTypeScriptTypes === "function"
		? nodeModule.stripTypeScriptTypes
		: null;
const REGEX_PRECEDING_KEYWORDS = new Set([
	"await",
	"case",
	"default",
	"delete",
	"do",
	"else",
	"extends",
	"in",
	"instanceof",
	"new",
	"of",
	"return",
	"throw",
	"typeof",
	"void",
	"yield",
]);
const FS_FUNCTIONS = new Set([
	"access",
	"accessSync",
	"copyFile",
	"copyFileSync",
	"createReadStream",
	"createWriteStream",
	"exists",
	"existsSync",
	"lstat",
	"lstatSync",
	"open",
	"openSync",
	"opendir",
	"opendirSync",
	"readFile",
	"readFileSync",
	"readdir",
	"readdirSync",
	"realpath",
	"realpathSync",
	"stat",
	"statSync",
]);
const FS_BARE_FUNCTIONS = new Set([
	"accessSync",
	"createReadStream",
	"createWriteStream",
	"existsSync",
	"lstatSync",
	"opendir",
	"opendirSync",
	"readFile",
	"readFileSync",
	"readdir",
	"readdirSync",
	"realpathSync",
	"statSync",
]);
const MULTI_PUNCTUATORS = [
	">>>=",
	"===",
	"!==",
	">>>",
	"**=",
	"&&=",
	"||=",
	"??=",
	"...",
	"<<=",
	">>=",
	"=>",
	"==",
	"!=",
	"<=",
	">=",
	"&&",
	"||",
	"??",
	"?.",
	"++",
	"--",
	"+=",
	"-=",
	"*=",
	"%=",
	"&=",
	"|=",
	"^=",
	"**",
	"<<",
	">>",
];

function isIdentifierStart(char) {
	if (!char) return false;
	const code = char.charCodeAt(0);
	return (
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		code === 36 ||
		code === 95 ||
		code >= 128
	);
}

function isIdentifierPart(char) {
	if (!char) return false;
	const code = char.charCodeAt(0);
	return isIdentifierStart(char) || (code >= 48 && code <= 57);
}

function sourceIsAnalyzable(source, file) {
	const ext = extensionOf(file);
	// Node's built-in parser used for validation does not parse JSX/TSX;
	// route those sources conservatively to full fallback instead of guessing.
	if (ext === ".jsx" || ext === ".tsx") return false;
	if (!RUNTIME_STRIP_TYPES) return true;
	const originalEmitWarning = process.emitWarning;
	process.emitWarning = function (warning, ...args) {
		const message = typeof warning === "string" ? warning : warning?.message;
		if (typeof message === "string" && message.includes("stripTypeScriptTypes")) return;
		return originalEmitWarning.call(this, warning, ...args);
	};
	try {
		RUNTIME_STRIP_TYPES(source, { mode: "strip" });
		return true;
	} catch (error) {
		// Unsupported TS-only constructs are still lexically analyzable.
		if (error && error.code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") return true;
		return false;
	} finally {
		process.emitWarning = originalEmitWarning;
	}
}

function tokenizeSource(source) {
	const tokens = [];
	const length = source.length;
	let pos = 0;
	let line = 1;
	let lastToken = null;
	let previousToken = null;
	let error = null;

	const push = (token) => {
		tokens.push(token);
		previousToken = lastToken;
		lastToken = token;
		return token;
	};

	const skipBlockComment = () => {
		pos += 2;
		while (pos < length) {
			if (source[pos] === "*" && source[pos + 1] === "/") {
				pos += 2;
				return true;
			}
			if (source[pos] === "\n") line++;
			pos++;
		}
		error = "unterminated block comment";
		return false;
	};

	const scanString = (quote) => {
		const startLine = line;
		let value = "";
		pos++;
		while (pos < length) {
			const char = source[pos];
			if (char === quote) {
				pos++;
				push({ type: "string", value, line: startLine });
				return true;
			}
			if (char === "\\") {
				const escaped = source[pos + 1];
				if (escaped === undefined) break;
				if (escaped === "\n") {
					line++;
					pos += 2;
					continue;
				}
				if (escaped === "\r") {
					if (source[pos + 2] === "\n") pos++;
					line++;
					pos += 2;
					continue;
				}
				pos++;
				const escape = source[pos];
				const simple = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", 0: "\0" };
				if (escape === "x" && /^[0-9a-fA-F]{2}$/.test(source.slice(pos + 1, pos + 3))) {
					value += String.fromCharCode(Number.parseInt(source.slice(pos + 1, pos + 3), 16));
					pos += 3;
				} else if (escape === "u" && source[pos + 1] === "{") {
					const end = source.indexOf("}", pos + 2);
					if (end > pos + 2 && /^[0-9a-fA-F]+$/.test(source.slice(pos + 2, end))) {
						value += String.fromCodePoint(Number.parseInt(source.slice(pos + 2, end), 16));
						pos = end + 1;
					} else {
						value += escape;
						pos++;
					}
				} else if (escape === "u" && /^[0-9a-fA-F]{4}$/.test(source.slice(pos + 1, pos + 5))) {
					value += String.fromCharCode(Number.parseInt(source.slice(pos + 1, pos + 5), 16));
					pos += 5;
				} else {
					value += simple[escape] ?? escape;
					pos++;
				}
				continue;
			}
			if (char === "\n" || char === "\r") {
				error = "unterminated string literal";
				return false;
			}
			value += char;
			pos++;
		}
		error = "unterminated string literal";
		return false;
	};

	const scanRegex = () => {
		const startLine = line;
		pos++;
		let inClass = false;
		while (pos < length) {
			const char = source[pos];
			if (char === "\\") {
				const next = source[pos + 1];
				if (next === undefined || next === "\n" || next === "\r") break;
				pos += 2;
				continue;
			}
			if (char === "\n" || char === "\r") break;
			if (char === "[") {
				inClass = true;
				pos++;
				continue;
			}
			if (char === "]") {
				inClass = false;
				pos++;
				continue;
			}
			if (char === "/" && !inClass) {
				pos++;
				while (pos < length && isIdentifierPart(source[pos])) pos++;
				push({ type: "regex", value: "", line: startLine });
				return true;
			}
			pos++;
		}
		error = "unterminated regular expression";
		return false;
	};

	const slashKind = () => {
		if (!lastToken) return "regex";
		if (["string", "number", "template", "regex"].includes(lastToken.type)) return "division";
		if (lastToken.type === "identifier") {
			if (
				previousToken?.type === "punctuator" &&
				(previousToken.value === "." || previousToken.value === "?.")
			) {
				return "division";
			}
			return REGEX_PRECEDING_KEYWORDS.has(lastToken.value) ? "regex" : "division";
		}
		if (lastToken.type === "punctuator") {
			if (lastToken.value === "}") return "ambiguous";
			return [")", "]", "++", "--"].includes(lastToken.value) ? "division" : "regex";
		}
		return "regex";
	};

	const scanTemplate = () => {
		const startLine = line;
		pos++;
		while (pos < length) {
			const char = source[pos];
			if (char === "\\") {
				const next = source[pos + 1];
				if (next === undefined) break;
				if (next === "\n") {
					line++;
					pos += 2;
					continue;
				}
				if (next === "\r") {
					if (source[pos + 2] === "\n") pos++;
					line++;
					pos += 2;
					continue;
				}
				pos += 2;
				continue;
			}
			if (char === "`") {
				pos++;
				push({ type: "template", value: "", line: startLine });
				return true;
			}
			if (char === "$" && source[pos + 1] === "{") {
				pos += 2;
				const outerLast = lastToken;
				const outerPrevious = previousToken;
				lastToken = null;
				previousToken = null;
				if (!scanCode(true)) return false;
				lastToken = outerLast;
				previousToken = outerPrevious;
				continue;
			}
			if (char === "\n") line++;
			pos++;
		}
		error = "unterminated template literal";
		return false;
	};

	const scanNumber = () => {
		const startLine = line;
		const start = pos;
		if (source[pos] === "0" && /[xXbBoO]/.test(source[pos + 1] ?? "")) {
			pos += 2;
			while (pos < length && /[0-9a-fA-F_]/.test(source[pos])) pos++;
		} else {
			while (pos < length && /[0-9_]/.test(source[pos])) pos++;
			if (source[pos] === ".") {
				pos++;
				while (pos < length && /[0-9_]/.test(source[pos])) pos++;
			}
			if (/[eE]/.test(source[pos] ?? "")) {
				pos++;
				if (source[pos] === "+" || source[pos] === "-") pos++;
				while (pos < length && /[0-9_]/.test(source[pos])) pos++;
			}
		}
		if (source[pos] === "n") pos++;
		push({ type: "number", value: source.slice(start, pos), line: startLine });
	};

	function scanCode(stopAtBrace = false) {
		let braceDepth = 0;
		while (pos < length) {
			const char = source[pos];
			if (char === " " || char === "\t" || char === "\r" || char === "\n" || char === "\f" || char === "\v") {
				if (char === "\n") line++;
				pos++;
				continue;
			}
			if (char === "#" && source[pos + 1] === "!" && pos === 0) {
				while (pos < length && source[pos] !== "\n") pos++;
				continue;
			}
			if (char === "/") {
				const next = source[pos + 1];
				if (next === "/") {
					pos += 2;
					while (pos < length && source[pos] !== "\n") pos++;
					continue;
				}
				if (next === "*") {
					if (!skipBlockComment()) return false;
					continue;
				}
				const kind = slashKind();
				if (kind === "ambiguous") {
					error = "ambiguous slash context";
					return false;
				}
				if (kind === "regex") {
					if (!scanRegex()) return false;
					continue;
				}
				if (next === "=") {
					pos += 2;
					push({ type: "punctuator", value: "/=", line });
					continue;
				}
				pos++;
				push({ type: "punctuator", value: "/", line });
				continue;
			}
			if (char === '"' || char === "'") {
				if (!scanString(char)) return false;
				continue;
			}
			if (char === "`") {
				if (!scanTemplate()) return false;
				continue;
			}
			if (isIdentifierStart(char)) {
				const start = pos;
				pos++;
				while (pos < length && isIdentifierPart(source[pos])) pos++;
				push({ type: "identifier", value: source.slice(start, pos), line });
				continue;
			}
			if (/[0-9]/.test(char) || (char === "." && /[0-9]/.test(source[pos + 1] ?? ""))) {
				scanNumber();
				continue;
			}
			if (char === "{") {
				if (stopAtBrace) braceDepth++;
				pos++;
				push({ type: "punctuator", value: "{", line });
				continue;
			}
			if (char === "}") {
				if (stopAtBrace && braceDepth === 0) {
					pos++;
					return true;
				}
				if (stopAtBrace) braceDepth--;
				pos++;
				push({ type: "punctuator", value: "}", line });
				continue;
			}
			let matched = null;
			for (const punctuator of MULTI_PUNCTUATORS) {
				if (source.startsWith(punctuator, pos)) {
					matched = punctuator;
					break;
				}
			}
			if (matched) {
				pos += matched.length;
				push({ type: "punctuator", value: matched, line });
				continue;
			}
			pos++;
			push({ type: "punctuator", value: char, line });
		}
		if (stopAtBrace) {
			error = "unterminated template expression";
			return false;
		}
		return true;
	}

	if (!scanCode(false)) return { ok: false, error };
	return { ok: true, tokens };
}

function precededByFsObject(tokens, index) {
	let cursor = index - 1;
	if (tokens[cursor]?.value !== ".") return false;
	cursor--;
	if (tokens[cursor]?.value === "promises" && tokens[cursor - 1]?.value === ".") {
		cursor -= 2;
	}
	const owner = tokens[cursor];
	return (
		owner?.type === "identifier" &&
		(owner.value === "fs" || owner.value === "fsp" || owner.value === "fsPromises")
	);
}

function analyzeSource(source, file) {
	if (!sourceIsAnalyzable(source, file)) return { ok: false, error: "unparseable source" };
	const tokenized = tokenizeSource(source);
	if (!tokenized.ok) return { ok: false, error: tokenized.error };
	const tokens = tokenized.tokens;
	const imports = [];
	let hasDynamicImport = false;
	let hasDynamicRequire = false;
	let hasDynamicFs = false;
	let hasDynamicEval = false;

	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (token.type !== "identifier") continue;
		const next = tokens[index + 1];

		if (token.value === "import") {
			if (next?.type === "punctuator" && next.value === "(") {
				hasDynamicImport = true;
				continue;
			}
			if (next?.type === "punctuator" && next.value === ".") continue;
			if (next?.type === "string") {
				imports.push({ specifier: next.value, kind: "import" });
				continue;
			}
			let cursor = index + 1;
			while (cursor < tokens.length) {
				const current = tokens[cursor];
				if (current.type === "punctuator" && current.value === ";") break;
				if (
					current.type === "identifier" &&
					current.value === "from" &&
					tokens[cursor + 1]?.type === "string"
				) {
					imports.push({ specifier: tokens[cursor + 1].value, kind: "import" });
					break;
				}
				cursor++;
			}
			continue;
		}

		if (token.value === "export") {
			let cursor = index + 1;
			if (
				tokens[cursor]?.type === "identifier" &&
				tokens[cursor].value === "type" &&
				(tokens[cursor + 1]?.value === "{" || tokens[cursor + 1]?.value === "*")
			) {
				cursor++;
			}
			const marker = tokens[cursor];
			if (marker?.type === "punctuator" && marker.value === "{") {
				let depth = 0;
				while (cursor < tokens.length) {
					if (tokens[cursor].value === "{") depth++;
					else if (tokens[cursor].value === "}") {
						depth--;
						if (depth === 0) break;
					}
					cursor++;
				}
				if (
					tokens[cursor + 1]?.type === "identifier" &&
					tokens[cursor + 1].value === "from" &&
					tokens[cursor + 2]?.type === "string"
				) {
					imports.push({ specifier: tokens[cursor + 2].value, kind: "import" });
				}
			} else if (marker?.type === "punctuator" && marker.value === "*") {
				cursor++;
				if (tokens[cursor]?.type === "identifier" && tokens[cursor].value === "as") {
					cursor += 2;
				}
				if (
					tokens[cursor]?.type === "identifier" &&
					tokens[cursor].value === "from" &&
					tokens[cursor + 1]?.type === "string"
				) {
					imports.push({ specifier: tokens[cursor + 1].value, kind: "import" });
				}
			}
			continue;
		}

		if (token.value === "require" && next?.type === "punctuator" && next.value === "(") {
			const argument = tokens[index + 2];
			if (argument?.type === "string" && tokens[index + 3]?.value === ")") {
				imports.push({ specifier: argument.value, kind: "require" });
			} else {
				hasDynamicRequire = true;
			}
			continue;
		}

		if (
			token.value === "eval" &&
			next?.type === "punctuator" &&
			next.value === "("
		) {
			hasDynamicEval = true;
			continue;
		}

		if (
			FS_FUNCTIONS.has(token.value) &&
			next?.type === "punctuator" &&
			next.value === "(" &&
			(FS_BARE_FUNCTIONS.has(token.value) || precededByFsObject(tokens, index))
		) {
			hasDynamicFs = true;
		}
	}

	return { ok: true, imports, hasDynamicImport, hasDynamicRequire, hasDynamicFs, hasDynamicEval };
}

function resolveLocalImport(fromFile, specifier, reader) {
	if (!specifier.startsWith("./") && !specifier.startsWith("../")) return { external: true };
	if (specifier.includes("\0") || specifier.includes("?") || specifier.includes("#")) {
		return { unresolved: true };
	}
	const joined = path.posix.normalize(
		path.posix.join(path.posix.dirname(fromFile), specifier),
	);
	if (!joined || joined === "." || joined === ".." || joined.startsWith("../") || joined.startsWith("/")) {
		return { unresolved: true };
	}
	const candidates = [joined];
	const ext = path.posix.extname(joined).toLowerCase();
	if ([".js", ".jsx", ".mjs", ".cjs"].includes(ext)) {
		const rootPath = joined.slice(0, -ext.length);
		for (const alt of [".ts", ".tsx", ".mts", ".cts"]) candidates.push(rootPath + alt);
	}
	if (!ext) {
		for (const extension of RESOLVE_EXTENSIONS) candidates.push(joined + extension);
	}
	for (const extension of RESOLVE_EXTENSIONS) {
		candidates.push(path.posix.join(joined, `index${extension}`));
	}
	for (const candidate of uniqueSorted(candidates)) {
		if (reader.hasFile(candidate)) return { file: candidate };
	}
	return { unresolved: true };
}

function scanSnapshot({ side, reader, seeds, inventory, bounds }) {
	const state = {
		limits: { scannedFiles: 0, bytes: 0, truncated: false },
		reasons: [],
		files: new Set(),
		edges: new Map(),
		dynamicImports: new Map(),
		childProcesses: new Map(),
		unmodeled: new Set(inventory.unmodeled),
	};
	const queue = [];
	const queued = new Set();
	const enqueue = (file) => {
		if (!isCodeFile(file) || queued.has(file)) return;
		queued.add(file);
		queue.push(file);
		state.files.add(file);
	};
	const addEdge = (from, to, kind) => {
		const edge = { from, to, kind };
		state.edges.set(canonicalJson(edge), edge);
	};
	const unresolved = (file) => {
		state.reasons.push({ kind: "unresolved-local-import", snapshot: side, from: file });
		state.unmodeled.add(file);
	};
	const addSpecifier = (fromFile, specifier, kind, reader) => {
		if (specifier === "child_process" || specifier === "node:child_process") {
			const entry = { from: fromFile, command: null };
			state.childProcesses.set(canonicalJson(entry), entry);
			return;
		}
		if (isNodeBuiltin(specifier)) return;
		const resolved = resolveLocalImport(fromFile, specifier, reader);
		if (resolved.external) {
			// External modules are not inspected here, so their behavior is unknown:
			// an imported wrapper could spawn processes or read arbitrary inputs.
			// Never treat an unmodeled external dependency as proof of absence.
			state.reasons.push({
				kind: "unmodeled-external-import",
				snapshot: side,
				from: fromFile,
			});
			state.unmodeled.add(fromFile);
			return;
		}
		if (resolved.unresolved) {
			unresolved(fromFile);
			return;
		}
		addEdge(fromFile, resolved.file, kind);
		if (isCodeFile(resolved.file)) enqueue(resolved.file);
		else state.files.add(resolved.file);
	};

	for (const seed of seedList(seeds)) enqueue(seed);

	while (queue.length > 0) {
		if (state.limits.scannedFiles >= bounds.maxFiles) {
			state.limits.truncated = true;
			state.reasons.push({ kind: "scan-file-limit", snapshot: side, limit: bounds.maxFiles });
			break;
		}
		const file = queue.shift();
		const remaining = bounds.maxBytes - state.limits.bytes;
		if (remaining <= 0) {
			state.limits.truncated = true;
			state.reasons.push({ kind: "scan-byte-limit", snapshot: side, limit: bounds.maxBytes });
			break;
		}
		const result = reader.read(file, remaining);
		if (result.missing) continue;
		if (result.error) {
			if (result.error.kind === "scan-byte-limit") state.limits.truncated = true;
			state.reasons.push({ ...result.error, snapshot: side });
			continue;
		}
		state.limits.scannedFiles++;
		state.limits.bytes += result.bytes;
		const source = result.content;
		const wrapper = parseCanonicalWrapper(source);
		if (wrapper) {
			addSpecifier(file, wrapper.specifier, "import", reader);
			continue;
		}
		const analyzed = analyzeSource(source, file);
		if (!analyzed.ok) {
			state.reasons.push({ kind: "unparseable-source", snapshot: side, from: file });
			state.unmodeled.add(file);
			continue;
		}
		if (analyzed.hasDynamicFs) {
			state.reasons.push({ kind: "dynamic-fs", snapshot: side, from: file });
			state.unmodeled.add(file);
		}
		for (const entry of analyzed.imports) {
			addSpecifier(file, entry.specifier, entry.kind, reader);
		}
		if (analyzed.hasDynamicImport) {
			const entry = { from: file, specifier: null };
			state.dynamicImports.set(canonicalJson(entry), entry);
		}
		if (analyzed.hasDynamicRequire) {
			state.reasons.push({ kind: "dynamic-require", snapshot: side, from: file });
			state.unmodeled.add(file);
		}
		if (analyzed.hasDynamicEval) {
			state.reasons.push({ kind: "dynamic-eval", snapshot: side, from: file });
			state.unmodeled.add(file);
		}
	}

	const reasons = sortedReasons(state.reasons);
	const graph = {
		complete: reasons.length === 0 && !state.limits.truncated,
		files: uniqueSorted([...state.files]),
		edges: [...state.edges.values()].sort(
			(a, b) =>
				compareText(a.from, b.from) ||
				compareText(a.to, b.to) ||
				compareText(a.kind, b.kind),
		),
		configs: [...inventory.configs],
		fixtures: [...inventory.fixtures],
		generated: [...inventory.generated],
		unmodeled: uniqueSorted([...state.unmodeled]),
		dynamicImports: [...state.dynamicImports.values()].sort(
			(a, b) => compareText(a.from, b.from),
		),
		childProcesses: [...state.childProcesses.values()].sort(
			(a, b) => compareText(a.from, b.from),
		),
		negativeDependencies: [...inventory.negativeDependencies],
	};
	return {
		graph,
		reasons,
		summary: {
			complete: graph.complete,
			fileCount: graph.files.length,
			edgeCount: graph.edges.length,
			scannedFiles: state.limits.scannedFiles,
			bytesRead: state.limits.bytes,
			truncated: state.limits.truncated,
		},
	};
}

function seedList(seeds) {
	const out = [];
	for (const raw of seeds) {
		const safe = safeRelativePath(raw);
		if (safe && isCodeFile(safe)) out.push(safe);
	}
	return uniqueSorted(out);
}

function markIncomplete(graph) {
	if (isPlainObject(graph)) return { ...graph, complete: false };
	return graph;
}

export function computeShadowImpact(input = {}) {
	const options = isPlainObject(input) ? input : {};
	const collectionReasons = [];
	const cwd = typeof options.cwd === "string" && options.cwd ? options.cwd : process.cwd();
	const bounds = normalizeBounds(options, collectionReasons);
	const explicit = options.oldGraph !== undefined || options.newGraph !== undefined;
	const inventory = normalizeInventory(options);
	let root = path.resolve(cwd);
	let oldGraph;
	let newGraph;
	let changedFiles;
	let changes;
	let oldSummary = null;
	let newSummary = null;

	if (explicit) {
		if (typeof options.repoRoot === "string" && options.repoRoot) {
			root = path.resolve(options.repoRoot);
		}
		oldGraph = options.oldGraph;
		newGraph = options.newGraph;
		changedFiles = options.changedFiles;
		const safeChanged = Array.isArray(changedFiles)
			? changedFiles.map(safeRelativePath).filter(Boolean)
			: null;
		changes = {
			source: "explicit-snapshots",
			base: null,
			files: safeChanged ? uniqueSorted(safeChanged) : null,
			tracked: null,
			untracked: null,
			deleted: null,
		};
	} else {
		const git = collectGitChanges(
			cwd,
			options.base ?? "HEAD",
			Math.max(10000, bounds.maxFiles * 20),
		);
		if (!git.ok) {
			collectionReasons.push(git.reason);
			changes = {
				source: "git-worktree",
				base: null,
				files: null,
				tracked: null,
				untracked: null,
				deleted: null,
			};
		} else {
			root = git.root;
			classifyGitChanges(git.changedFiles, inventory, collectionReasons);
			classifyNewPaths({
				changedFiles: git.changedFiles,
				oldPaths: git.oldPaths,
				inventory,
				negatives: negativePatterns(inventory.negativeDependencies),
				reasons: collectionReasons,
			});
			oldGraph = undefined;
			newGraph = undefined;
			changedFiles = git.changedFiles;
			changes = {
				source: "git-worktree",
				base: git.base,
				files: git.changedFiles,
				tracked: git.tracked,
				untracked: git.untracked,
				deleted: git.deleted,
			};
			const planProbe = resolvePlan({ options, cwd, root });
			const seeds = [
				...git.changedFiles,
				...(planProbe.ok ? planFiles(planProbe.plan, root) : []),
			];
			const oldReader = makeOldReader(root, git.base, git.oldPaths);
			const newReader = makeNewReader(root);
			const oldScan = scanSnapshot({
				side: "old",
				reader: oldReader,
				seeds,
				inventory,
				bounds,
			});
			const newScan = scanSnapshot({
				side: "new",
				reader: newReader,
				seeds,
				inventory,
				bounds,
			});
			oldGraph = oldScan.graph;
			newGraph = newScan.graph;
			oldSummary = oldScan.summary;
			newSummary = newScan.summary;
			collectionReasons.push(...oldScan.reasons, ...newScan.reasons);
		}
	}

	const planResult = resolvePlan({ options, cwd, root });
	if (!planResult.ok) collectionReasons.push(planResult.reason);

	// Any collection/plan unknown routes every group to full fallback, never a
	// spurious simulated hit.
	if (collectionReasons.length > 0) {
		oldGraph = markIncomplete(oldGraph);
		newGraph = markIncomplete(newGraph);
	}

	const closure = computeShadowClosure({
		oldGraph,
		newGraph,
		changedFiles,
		negativeDependencies: options.negativeDependencies,
	});

	let groups = null;
	if (planResult.ok) {
		try {
			groups = computeShadowGroups({
				plan: planResult.plan,
				repoRoot: root,
				oldGraph,
				newGraph,
				changedFiles,
				negativeDependencies: options.negativeDependencies,
				security: options.security,
				execution: options.execution,
				baselineFingerprints: options.baselineFingerprints ?? options.baseline,
			});
		} catch {
			collectionReasons.push({ kind: "shadow-groups-unavailable" });
			groups = null;
		}
	}

	const fallbackReasons = sortedReasons([
		...collectionReasons,
		...closure.fallback.reasons,
		...(groups ? groups.fallback.reasons : []),
	]);
	const fallbackRequired = fallbackReasons.length > 0 || !groups || closure.fallback.required;
	const fallback = {
		required: fallbackRequired,
		target: fallbackRequired ? FULL_FALLBACK_TARGET : null,
		reasons: fallbackReasons,
	};
	const explanations = groups
		? groups.groups.map((group) => ({
				id: group.id,
				status: group.status,
				countedAs: group.countedAs,
				proposedHit: group.proposedHit,
				cached: false,
				fresh: false,
				executeInFullGate: true,
				skipsExecution: false,
				reasons: group.reasons,
			}))
		: [];
	const counts = groups
		? groups.counts
		: {
				compatibilityGroups: null,
				isolatedFiles: null,
				totalEntries: null,
				simulatedHits: null,
				misses: null,
				unknown: null,
				cached: 0,
				fresh: 0,
			};

	return {
		schemaVersion: SHADOW_IMPACT_SCHEMA_VERSION,
		mode: "shadow-only",
		proposalOnly: true,
		executeFullUncached: true,
		reuseAuthorized: false,
		cacheWrite: false,
		skipsExecution: false,
		input: {
			source: explicit ? "explicit-snapshots" : "git-worktree",
			base: changes.base,
			plan: planResult.ok
				? {
						ok: true,
						grouped: planResult.plan.grouped.length,
						isolated: planResult.plan.isolated.length,
					}
				: { ok: false, reason: planResult.reason },
			scan:
				explicit || !oldSummary
					? null
					: { old: oldSummary, new: newSummary, bounds },
		},
		launcherPlan: planResult.ok ? summarizeLauncherPlan(planResult.plan, root) : null,
		changes,
		fallback,
		counts,
		closure,
		groups,
		digests: {
			changes: digest({
				source: changes.source,
				base: changes.base,
				files: changes.files,
				tracked: changes.tracked,
				untracked: changes.untracked,
			}),
			oldGraph: digest(oldGraph ?? null),
			newGraph: digest(newGraph ?? null),
		},
		explanations,
	};
}
