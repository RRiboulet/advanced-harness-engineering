#!/usr/bin/env node
// Zero-dependency quality-gate runner with deterministic git tree-hash receipts.
//
// Reads `.agent/quality.yaml` (reusable-coding-quality v1), hashes the current
// git HEAD + working tree + untracked files, and caches passing check receipts
// in `<gitDir>/quality-gate-receipts.json` (isolated per worktree).

import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RECEIPTS_FILENAME = "quality-gate-receipts.json";
export const MAX_RECEIPTS = 64;
export const DEFAULT_TIMEOUT_SECONDS = 300;
const MAX_CAPTURED_OUTPUT_CHARS = 64 * 1024;
const JSON_TAIL_CHARS = 4096;
const SAFE_GIT_FLAGS = [
	"-c", "core.fsmonitor=false",
	"-c", "core.hooksPath=/dev/null",
	"-c", "diff.external=",
	"--no-optional-locks",
];

export function sha256(input) {
	return crypto.createHash("sha256").update(input).digest("hex");
}

// ---------------------------------------------------------------------------
// Minimal YAML parser for reusable-coding-quality v1
// ---------------------------------------------------------------------------

function stripInlineComment(line) {
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (inSingle) {
			if (ch === "'" && line[i + 1] === "'") {
				i++;
			} else if (ch === "'") {
				inSingle = false;
			}
			continue;
		}
		if (inDouble) {
			if (ch === "\\") {
				i++;
			} else if (ch === '"') {
				inDouble = false;
			}
			continue;
		}
		if (ch === "'") {
			inSingle = true;
		} else if (ch === '"') {
			inDouble = true;
		} else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
			return line.slice(0, i).trimEnd();
		}
	}
	return line.trimEnd();
}

function unescapeDoubleQuoted(raw) {
	let out = "";
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (ch !== "\\") {
			out += ch;
			continue;
		}
		const next = raw[++i];
		if (next === undefined) {
			out += "\\";
			break;
		}
		switch (next) {
			case "\\": out += "\\"; break;
			case '"': out += '"'; break;
			case "/": out += "/"; break;
			case "n": out += "\n"; break;
			case "r": out += "\r"; break;
			case "t": out += "\t"; break;
			case "0": out += "\0"; break;
			case "b": out += "\b"; break;
			case "f": out += "\f"; break;
			case "x": {
				const hex = raw.slice(i + 1, i + 3);
				if (/^[0-9a-fA-F]{2}$/.test(hex)) {
					out += String.fromCharCode(Number.parseInt(hex, 16));
					i += 2;
				} else {
					out += "\\x";
				}
				break;
			}
			case "u": {
				const hex = raw.slice(i + 1, i + 5);
				if (/^[0-9a-fA-F]{4}$/.test(hex)) {
					out += String.fromCharCode(Number.parseInt(hex, 16));
					i += 4;
				} else {
					out += "\\u";
				}
				break;
			}
			default:
				out += `\\${next}`;
		}
	}
	return out;
}

function splitFlowItems(inner) {
	const items = [];
	let current = "";
	let inSingle = false;
	let inDouble = false;
	let depth = 0;
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i];
		if (inSingle) {
			current += ch;
			if (ch === "'" && inner[i + 1] === "'") {
				current += inner[++i];
			} else if (ch === "'") {
				inSingle = false;
			}
			continue;
		}
		if (inDouble) {
			current += ch;
			if (ch === "\\" && i + 1 < inner.length) {
				current += inner[++i];
			} else if (ch === '"') {
				inDouble = false;
			}
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			current += ch;
		} else if (ch === '"') {
			inDouble = true;
			current += ch;
		} else if (ch === "[" || ch === "{") {
			depth++;
			current += ch;
		} else if (ch === "]" || ch === "}") {
			depth = Math.max(0, depth - 1);
			current += ch;
		} else if (ch === "," && depth === 0) {
			items.push(current.trim());
			current = "";
		} else {
			current += ch;
		}
	}
	if (current.trim().length > 0) {
		items.push(current.trim());
	}
	return items;
}

function parseScalar(raw, lineNum = null) {
	const loc = lineNum ? ` on line ${lineNum}` : "";
	const s = raw.trim();
	if (s === "") return "";
	if (s === "[]") return [];
	if (s === "{}") return {};
	if (s.startsWith("[")) {
		if (!s.endsWith("]")) {
			throw new Error(`Unsupported YAML syntax${loc}: unclosed or multi-line flow sequence`);
		}
		const inner = s.slice(1, -1).trim();
		if (!inner) return [];
		return splitFlowItems(inner).map((item) => parseScalar(item, lineNum));
	}
	if (s.startsWith("{")) {
		throw new Error(`Unsupported YAML syntax${loc}: flow mappings are not supported (use block mapping)`);
	}
	if (s.startsWith('"')) {
		if (s.length < 2 || !s.endsWith('"')) {
			throw new Error(`Invalid YAML syntax${loc}: unterminated double-quoted string`);
		}
		return unescapeDoubleQuoted(s.slice(1, -1));
	}
	if (s.startsWith("'")) {
		if (s.length < 2 || !s.endsWith("'")) {
			throw new Error(`Invalid YAML syntax${loc}: unterminated single-quoted string`);
		}
		return s.slice(1, -1).replace(/''/g, "'");
	}
	if (s.startsWith("&") || s.startsWith("*")) {
		throw new Error(`Unsupported YAML syntax${loc}: anchors and aliases are not supported`);
	}
	if (s === "true") return true;
	if (s === "false") return false;
	if (s === "null" || s === "~") return null;
	if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
	return s;
}

function splitKeyValue(text) {
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (inSingle) {
			if (ch === "'" && text[i + 1] === "'") i++;
			else if (ch === "'") inSingle = false;
			continue;
		}
		if (inDouble) {
			if (ch === "\\") i++;
			else if (ch === '"') inDouble = false;
			continue;
		}
		if (ch === "'") inSingle = true;
		else if (ch === '"') inDouble = true;
		else if (ch === ":" && (i + 1 === text.length || /\s/.test(text[i + 1]))) {
			return [text.slice(0, i).trim(), text.slice(i + 1).trim()];
		}
	}
	return null;
}

function countIndent(line) {
	let i = 0;
	while (i < line.length && line[i] === " ") i++;
	return i;
}

function parseBlockScalarHeader(val) {
	const m = val.match(/^([|>])([+-])?(\d+)?$/) || val.match(/^([|>])(\d+)?([+-])?$/);
	if (!m) return null;
	const style = m[1];
	let chomp = "clip";
	let explicitIndent = null;
	for (const group of [m[2], m[3]]) {
		if (!group) continue;
		if (group === "-" || group === "+") chomp = group === "-" ? "strip" : "keep";
		else explicitIndent = Number.parseInt(group, 10);
	}
	return { style, chomp, explicitIndent };
}

function readBlockScalar(lines, startIdx, parentIndent, header) {
	let contentIndent = header.explicitIndent !== null ? parentIndent + header.explicitIndent : null;
	const rawLines = [];
	let idx = startIdx;

	while (idx < lines.length) {
		const line = lines[idx];
		if (line.trim() === "") {
			rawLines.push({ blank: true, text: "" });
			idx++;
			continue;
		}
		const indent = countIndent(line);
		if (contentIndent === null) {
			if (indent <= parentIndent) break;
			contentIndent = indent;
		} else if (indent < contentIndent) {
			break;
		}
		rawLines.push({ blank: false, text: line.slice(contentIndent) });
		idx++;
	}

	let trailingBlanks = 0;
	while (rawLines.length > 0 && rawLines[rawLines.length - 1].blank) {
		rawLines.pop();
		trailingBlanks++;
	}

	let body = "";
	if (rawLines.length > 0) {
		if (header.style === "|") {
			body = rawLines.map((l) => (l.blank ? "" : l.text)).join("\n");
		} else {
			// Folded block scalar (`>`)
			const parts = [];
			let prevWasFoldable = false;
			for (let i = 0; i < rawLines.length; i++) {
				const entry = rawLines[i];
				if (entry.blank) {
					parts.push("\n");
					prevWasFoldable = false;
					continue;
				}
				const isIndented = /^[ \t]/.test(entry.text);
				if (parts.length > 0) {
					if (!isIndented && prevWasFoldable) {
						parts.push(" ");
					} else if (parts[parts.length - 1] !== "\n") {
						parts.push("\n");
					}
				}
				parts.push(entry.text);
				prevWasFoldable = !isIndented;
			}
			body = parts.join("");
		}
	}

	if (header.chomp === "keep") {
		if (rawLines.length > 0 || trailingBlanks > 0) {
			body += "\n".repeat(trailingBlanks + (rawLines.length > 0 ? 1 : 0));
		}
	} else if (header.chomp === "clip") {
		if (rawLines.length > 0) {
			body += "\n";
		}
	}
	return { value: body, nextIdx: idx };
}

function nextMeaningfulLine(lines, startIdx) {
	for (let i = startIdx; i < lines.length; i++) {
		const rawLine = lines[i];
		const stripped = stripInlineComment(rawLine);
		if (stripped.trim() !== "") {
			if (/^[ ]*\t/.test(rawLine)) {
				throw new Error(`Unsupported YAML syntax on line ${i + 1}: tabs are not allowed for indentation`);
			}
			const content = stripped.trim();
			if (content === "---" || content.startsWith("--- ") || content === "..." || content.startsWith("... ")) {
				throw new Error(`Unsupported YAML syntax on line ${i + 1}: document markers (--- / ...) are not supported`);
			}
			return { idx: i, indent: countIndent(stripped), content };
		}
	}
	return null;
}

function parseBlock(lines, startIdx, minIndent) {
	const first = nextMeaningfulLine(lines, startIdx);
	if (!first || first.indent < minIndent) {
		return { value: {}, nextIdx: startIdx };
	}
	if (first.content === "-" || first.content.startsWith("- ")) {
		return parseSequence(lines, first.idx, first.indent);
	}
	return parseMapping(lines, first.idx, first.indent);
}

function parseSequence(lines, startIdx, seqIndent) {
	const result = [];
	let idx = startIdx;
	while (idx < lines.length) {
		const next = nextMeaningfulLine(lines, idx);
		if (!next || next.indent < seqIndent) break;
		if (next.indent > seqIndent) {
			throw new Error(`Invalid YAML indentation on line ${next.idx + 1}: unexpected indent ${next.indent} in sequence (expected ${seqIndent})`);
		}
		if (!(next.content === "-" || next.content.startsWith("- "))) break;

		idx = next.idx;
		const afterDash = next.content.length === 1 ? "" : next.content.slice(2).trim();
		if (afterDash === "") {
			const child = nextMeaningfulLine(lines, idx + 1);
			if (!child || child.indent <= seqIndent) {
				result.push(null);
				idx++;
			} else {
				const parsed = parseBlock(lines, child.idx, child.indent);
				result.push(parsed.value);
				idx = parsed.nextIdx;
			}
			continue;
		}

		const kv = splitKeyValue(afterDash);
		if (kv) {
			const itemIndent = seqIndent + 2;
			const obj = {};
			const key = String(parseScalar(kv[0], next.idx + 1));
			const rawVal = kv[1];
			const blockHeader = parseBlockScalarHeader(rawVal);
			if (blockHeader) {
				const block = readBlockScalar(lines, idx + 1, itemIndent, blockHeader);
				obj[key] = block.value;
				idx = block.nextIdx;
			} else if (rawVal === "") {
				const child = nextMeaningfulLine(lines, idx + 1);
				if (!child || child.indent <= itemIndent) {
					obj[key] = null;
					idx++;
				} else {
					const parsed = parseBlock(lines, child.idx, child.indent);
					obj[key] = parsed.value;
					idx = parsed.nextIdx;
				}
			} else {
				obj[key] = parseScalar(rawVal, next.idx + 1);
				idx++;
			}

			// Read any remaining keys belonging to this mapping item
			const rest = parseMapping(lines, idx, itemIndent, obj);
			idx = rest.nextIdx;
			result.push(obj);
		} else {
			result.push(parseScalar(afterDash, next.idx + 1));
			idx++;
		}
	}
	return { value: result, nextIdx: idx };
}

function parseMapping(lines, startIdx, mapIndent, target = {}) {
	let idx = startIdx;
	while (idx < lines.length) {
		const next = nextMeaningfulLine(lines, idx);
		if (!next || next.indent < mapIndent) break;
		if (next.indent > mapIndent) {
			throw new Error(`Invalid YAML indentation on line ${next.idx + 1}: unexpected indent ${next.indent} (expected ${mapIndent})`);
		}
		if (next.content === "-" || next.content.startsWith("- ")) {
			throw new Error(`Invalid YAML syntax on line ${next.idx + 1}: unexpected sequence item in mapping`);
		}

		const kv = splitKeyValue(next.content);
		if (!kv) {
			throw new Error(`Invalid YAML mapping line ${next.idx + 1}: ${next.content}`);
		}
		idx = next.idx;
		const key = String(parseScalar(kv[0], next.idx + 1));
		const rawVal = kv[1];
		const blockHeader = parseBlockScalarHeader(rawVal);
		if (blockHeader) {
			const block = readBlockScalar(lines, idx + 1, mapIndent, blockHeader);
			target[key] = block.value;
			idx = block.nextIdx;
		} else if (rawVal === "") {
			const child = nextMeaningfulLine(lines, idx + 1);
			if (!child || child.indent < mapIndent) {
				target[key] = null;
				idx++;
			} else if (child.indent === mapIndent) {
				if (child.content === "-" || child.content.startsWith("- ")) {
					const parsed = parseSequence(lines, child.idx, child.indent);
					target[key] = parsed.value;
					idx = parsed.nextIdx;
				} else {
					target[key] = null;
					idx++;
				}
			} else if (child.content === "-" || child.content.startsWith("- ")) {
				const parsed = parseSequence(lines, child.idx, child.indent);
				target[key] = parsed.value;
				idx = parsed.nextIdx;
			} else {
				const parsed = parseBlock(lines, child.idx, child.indent);
				target[key] = parsed.value;
				idx = parsed.nextIdx;
			}
		} else {
			target[key] = parseScalar(rawVal, next.idx + 1);
			idx++;
		}
	}
	return { value: target, nextIdx: idx };
}

export function parseQualityYaml(yamlText) {
	if (typeof yamlText !== "string") {
		throw new TypeError("parseQualityYaml expects a string");
	}
	const normalized = yamlText.replace(/\r\n?/g, "\n");
	const lines = normalized.split("\n");
	const first = nextMeaningfulLine(lines, 0);
	if (!first) return { commands: {} };
	const { value, nextIdx } = parseBlock(lines, first.idx, first.indent);
	const trailing = nextMeaningfulLine(lines, nextIdx);
	if (trailing) {
		throw new Error(`Invalid YAML syntax on line ${trailing.idx + 1}: unexpected trailing content`);
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("quality.yaml root must be a YAML mapping");
	}
	return value;
}

// ---------------------------------------------------------------------------
// Config loading & step resolution
// ---------------------------------------------------------------------------

function gitStdout(cwd, args) {
	const res = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (res.status !== 0) return null;
	return res.stdout.trim();
}

export function loadQualityConfig(cwd = process.cwd(), configPath) {
	const baseCwd = path.resolve(cwd || process.cwd());
	let resolvedPath = null;
	if (configPath) {
		resolvedPath = path.isAbsolute(configPath) ? configPath : path.resolve(baseCwd, configPath);
	} else {
		const direct = path.join(baseCwd, ".agent", "quality.yaml");
		if (fs.existsSync(direct)) {
			resolvedPath = direct;
		} else {
			const top = gitStdout(baseCwd, ["rev-parse", "--show-toplevel"]);
			if (top) {
				const fromTop = path.join(top, ".agent", "quality.yaml");
				if (fs.existsSync(fromTop)) resolvedPath = fromTop;
			}
			if (!resolvedPath) resolvedPath = direct;
		}
	}

	if (!fs.existsSync(resolvedPath)) {
		throw new Error(`Quality config not found: ${resolvedPath}`);
	}
	const raw = fs.readFileSync(resolvedPath, "utf8");
	const parsed = parseQualityYaml(raw);
	if (!parsed.commands || typeof parsed.commands !== "object" || Array.isArray(parsed.commands)) {
		throw new Error(`Invalid quality config (${resolvedPath}): missing "commands" mapping`);
	}
	return {
		configPath: resolvedPath,
		schema: parsed.schema ?? null,
		version: parsed.version ?? null,
		commands: parsed.commands,
	};
}

function buildCheckIndex(commands) {
	const byName = new Map();
	for (const [stage, items] of Object.entries(commands)) {
		if (!Array.isArray(items)) continue;
		for (const item of items) {
			if (!item || typeof item !== "object") continue;
			const name = typeof item.name === "string" ? item.name.trim() : "";
			if (!name) {
				if (!Array.isArray(item.steps)) {
					throw new Error(`Unnamed check in stage "${stage}" — every leaf check in quality.yaml must have a non-empty "name"`);
				}
				continue;
			}
			if (byName.has(name)) {
				const prev = byName.get(name);
				throw new Error(`Duplicate check name "${name}" in quality.yaml (stages "${prev.stage}" and "${stage}")`);
			}
			byName.set(name, { stage, item });
		}
	}
	return byName;
}

function normalizeCheckFields(item, name, stage) {
	let timeoutSeconds = DEFAULT_TIMEOUT_SECONDS;
	if (item.timeout_seconds !== undefined && item.timeout_seconds !== null) {
		if (typeof item.timeout_seconds !== "number" || !Number.isFinite(item.timeout_seconds) || item.timeout_seconds <= 0) {
			throw new Error(`Invalid timeout_seconds for check "${name}" in stage "${stage}": expected positive number`);
		}
		timeoutSeconds = item.timeout_seconds;
	}

	let workingDirectory = ".";
	if (item.working_directory !== undefined && item.working_directory !== null) {
		if (typeof item.working_directory !== "string" || !item.working_directory.trim()) {
			throw new Error(`Invalid working_directory for check "${name}" in stage "${stage}": expected non-empty string`);
		}
		workingDirectory = item.working_directory.trim();
	}

	let environment = null;
	if (item.environment !== undefined && item.environment !== null) {
		if (typeof item.environment !== "object" || Array.isArray(item.environment)) {
			throw new Error(`Invalid environment for check "${name}" in stage "${stage}": expected a mapping`);
		}
		environment = {};
		for (const [k, v] of Object.entries(item.environment)) {
			if (v !== null && v !== undefined && typeof v === "object") {
				throw new Error(`Invalid environment value for "${k}" in check "${name}": expected scalar`);
			}
			environment[k] = v === null || v === undefined ? "" : String(v);
		}
	}

	let required = true;
	if (item.required !== undefined) {
		if (typeof item.required !== "boolean") {
			throw new Error(`Invalid required for check "${name}" in stage "${stage}": expected boolean`);
		}
		required = item.required;
	}

	let cache = true;
	if (item.cache !== undefined) {
		if (typeof item.cache !== "boolean") {
			throw new Error(`Invalid cache for check "${name}" in stage "${stage}": expected boolean`);
		}
		cache = item.cache;
	}

	return {
		timeoutSeconds,
		workingDirectory,
		environment,
		required,
		cache,
	};
}

function computeCheckHash({ command, timeoutSeconds, workingDirectory, environment }) {
	const sortedEnv =
		environment && Object.keys(environment).length > 0
			? Object.fromEntries(Object.entries(environment).sort(([a], [b]) => a.localeCompare(b)))
			: null;
	return sha256(
		JSON.stringify({
			command: command.trim(),
			timeoutSeconds: timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
			workingDirectory: workingDirectory ?? ".",
			environment: sortedEnv,
		}),
	);
}

function resolveWorkingDirectory(repoRoot, workingDirectory, checkName) {
	if (!workingDirectory || workingDirectory === ".") {
		return repoRoot;
	}
	if (path.isAbsolute(workingDirectory)) {
		throw new Error(`Check "${checkName}" working_directory "${workingDirectory}" must be relative to repository root`);
	}
	const resolved = path.resolve(repoRoot, workingDirectory);
	const rel = path.relative(repoRoot, resolved);
	if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
		throw new Error(`Check "${checkName}" working_directory "${workingDirectory}" escapes repository root`);
	}
	if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
		throw new Error(`Check "${checkName}" working_directory "${workingDirectory}" does not exist or is not a directory: ${resolved}`);
	}
	const realRoot = fs.realpathSync(repoRoot);
	const realTarget = fs.realpathSync(resolved);
	const realRel = path.relative(realRoot, realTarget);
	if (realRel === ".." || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
		throw new Error(`Check "${checkName}" working_directory "${workingDirectory}" escapes repository root via symlink`);
	}
	return resolved;
}

export function resolveSteps(config, { stage, check } = {}) {
	if (!config || !config.commands || typeof config.commands !== "object") {
		throw new Error("resolveSteps requires a loaded quality config with commands");
	}
	const commands = config.commands;
	const byName = buildCheckIndex(commands);
	const resolved = [];
	const seenLeaf = new Set();

	function expandItem(item, itemStage, visiting) {
		if (!item || typeof item !== "object") return;
		const name = typeof item.name === "string" ? item.name : "";
		if (Array.isArray(item.steps)) {
			if (name) {
				if (visiting.has(name)) {
					const chain = [...visiting, name].join(" -> ");
					throw new Error(`Cycle detected in quality.yaml steps: ${chain}`);
				}
				visiting.add(name);
			}
			for (const ref of item.steps) {
				const refName = String(ref);
				if (visiting.has(refName)) {
					const chain = [...visiting, refName].join(" -> ");
					throw new Error(`Cycle detected in quality.yaml steps: ${chain}`);
				}
				const target = byName.get(refName);
				if (!target) {
					const available = [...byName.keys()].join(", ") || "(none)";
					throw new Error(
						`Unknown step "${refName}" referenced by "${name || itemStage}". Available checks: ${available}`,
					);
				}
				expandItem(target.item, target.stage, visiting);
			}
			if (name) visiting.delete(name);
			return;
		}

		if (!name) {
			throw new Error(`Unnamed check in stage "${itemStage}" — every leaf check in quality.yaml must have a non-empty "name"`);
		}
		if (typeof item.command !== "string" || !item.command.trim()) {
			throw new Error(`Check "${name}" in stage "${itemStage}" has neither "command" nor "steps"`);
		}
		if (seenLeaf.has(name)) return;
		seenLeaf.add(name);
		const fields = normalizeCheckFields(item, name, itemStage);
		resolved.push({
			name,
			command: item.command,
			...fields,
			stage: itemStage,
		});
	}

	const checkNames = Array.isArray(check)
		? check.flatMap((c) => String(c).split(",")).map((c) => c.trim()).filter(Boolean)
		: typeof check === "string"
			? check.split(",").map((c) => c.trim()).filter(Boolean)
			: [];

	if (!stage && checkNames.length === 0) {
		throw new Error("Specify at least one of --stage <name> or --check <name>");
	}

	if (stage) {
		if (!Object.hasOwn(commands, stage)) {
			const available = Object.keys(commands).join(", ");
			throw new Error(`Unknown stage "${stage}". Available stages: ${available}`);
		}
		const stageItems = commands[stage];
		if (Array.isArray(stageItems)) {
			for (const item of stageItems) {
				expandItem(item, stage, new Set());
			}
		}
	}

	for (const checkName of checkNames) {
		const entry = byName.get(checkName);
		if (!entry) {
			const available = [...byName.keys()].join(", ") || "(none)";
			throw new Error(`Unknown check "${checkName}". Available checks: ${available}`);
		}
		expandItem(entry.item, entry.stage, new Set());
	}

	if (resolved.length === 0) {
		throw new Error(`No checks resolved for ${stage ? `stage "${stage}"` : "selection"}`);
	}

	return resolved;
}

// ---------------------------------------------------------------------------
// Deterministic git tree hashing
// ---------------------------------------------------------------------------

function parsePorcelainZ(buf) {
	const entries = [];
	let i = 0;
	while (i < buf.length) {
		const nul1 = buf.indexOf(0, i);
		if (nul1 === -1) break;
		const rec = buf.subarray(i, nul1).toString("utf8");
		i = nul1 + 1;
		if (rec.length < 3) continue;
		const xy = rec.slice(0, 2);
		const path1 = rec.slice(3);
		let path2 = "";
		if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
			const nul2 = buf.indexOf(0, i);
			if (nul2 !== -1) {
				path2 = buf.subarray(i, nul2).toString("utf8");
				i = nul2 + 1;
			}
		}
		entries.push({ xy, path1, path2 });
	}
	entries.sort((a, b) => {
		const ka = `${a.xy}\0${a.path1}\0${a.path2}`;
		const kb = `${b.xy}\0${b.path1}\0${b.path2}`;
		return ka < kb ? -1 : ka > kb ? 1 : 0;
	});
	return entries;
}

export function computeTreeHash(cwd = process.cwd(), visited = new Set()) {
	const baseCwd = path.resolve(cwd || process.cwd());
	const repoRoot = gitStdout(baseCwd, [...SAFE_GIT_FLAGS, "rev-parse", "--show-toplevel"]);
	if (!repoRoot) return null;
	let realRoot = repoRoot;
	try {
		realRoot = fs.realpathSync(repoRoot);
	} catch {
		// keep repoRoot
	}
	if (visited.has(realRoot)) return null;
	const nextVisited = new Set(visited);
	nextVisited.add(realRoot);

	const rawGitDir = gitStdout(baseCwd, [...SAFE_GIT_FLAGS, "rev-parse", "--git-dir"]);
	if (!rawGitDir) return null;
	const gitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(baseCwd, rawGitDir);

	const head = gitStdout(repoRoot, [...SAFE_GIT_FLAGS, "rev-parse", "--verify", "HEAD"]) ?? "UNBORN";
	const statusRes = spawnSync("git", [...SAFE_GIT_FLAGS, "status", "--porcelain=v1", "-z", "--untracked-files=all"], {
		cwd: repoRoot,
		maxBuffer: 64 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (statusRes.status !== 0) return null;

	const entries = parsePorcelainZ(statusRes.stdout || Buffer.alloc(0));
	const hasher = crypto.createHash("sha256");
	hasher.update(`HEAD:${head}\0`);

	for (const entry of entries) {
		hasher.update(`ENTRY:${entry.xy}\0${entry.path1}\0${entry.path2}\0`);
		const absPath = path.join(repoRoot, entry.path1);
		let stat;
		try {
			stat = fs.lstatSync(absPath);
		} catch {
			hasher.update("MISSING\0");
			continue;
		}
		if (stat.isSymbolicLink()) {
			const target = fs.readlinkSync(absPath);
			hasher.update(`SYMLINK:${target}\0`);
		} else if (stat.isFile()) {
			hasher.update(`FILE:${stat.size}\0`);
			hasher.update(fs.readFileSync(absPath));
			hasher.update("\0");
		} else if (stat.isDirectory()) {
			if (fs.existsSync(path.join(absPath, ".git"))) {
				const subTree = computeTreeHash(absPath, nextVisited);
				hasher.update(`SUBMODULE:${subTree ? subTree.hash : "ERR"}\0`);
			} else {
				hasher.update("DIR\0");
			}
		} else {
			hasher.update("OTHER\0");
		}
	}

	const hash = hasher.digest("hex");
	return {
		hash,
		shortHash: hash.slice(0, 12),
		repoRoot,
		gitDir,
	};
}

// ---------------------------------------------------------------------------
// Receipt storage
// ---------------------------------------------------------------------------

function receiptsFilePath(gitDir) {
	return path.join(gitDir, RECEIPTS_FILENAME);
}

function readReceipts(gitDir) {
	const file = receiptsFilePath(gitDir);
	if (!fs.existsSync(file)) return [];
	try {
		const raw = fs.readFileSync(file, "utf8");
		const data = JSON.parse(raw);
		if (!data || !Array.isArray(data.receipts)) return [];
		return data.receipts.filter(
			(r) =>
				r &&
				typeof r.treeHash === "string" &&
				typeof r.checkName === "string" &&
				typeof r.commandHash === "string",
		);
	} catch {
		return [];
	}
}

function writeReceiptsAtomic(gitDir, receipts) {
	const file = receiptsFilePath(gitDir);
	const bounded = receipts.slice(-MAX_RECEIPTS);
	const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
	try {
		fs.writeFileSync(tmp, JSON.stringify({ version: 1, receipts: bounded }, null, 2) + "\n", "utf8");
		fs.renameSync(tmp, file);
	} catch (err) {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			// ignore cleanup error
		}
		throw err;
	}
}

function recordReceipt(gitDir, receipt) {
	const existing = readReceipts(gitDir).filter(
		(r) =>
			!(
				r.treeHash === receipt.treeHash &&
				r.checkName === receipt.checkName &&
				r.commandHash === receipt.commandHash
			),
	);
	existing.push(receipt);
	writeReceiptsAtomic(gitDir, existing);
}

function findMatchingReceipt(receipts, treeHash, checkName, commandHash) {
	return receipts.find(
		(r) => r.treeHash === treeHash && r.checkName === checkName && r.commandHash === commandHash,
	);
}

export function getReceiptStatus(cwd = process.cwd(), { configPath } = {}) {
	const tree = computeTreeHash(cwd);
	if (!tree) return null;

	const receipts = readReceipts(tree.gitDir);
	let config = null;
	let configError = null;
	try {
		config = loadQualityConfig(tree.repoRoot, configPath);
	} catch (err) {
		config = null;
		configError = err instanceof Error ? err.message : String(err);
	}

	const treeReceipts = receipts.filter((r) => r.treeHash === tree.hash);
	const passedChecksSet = new Set();

	if (config) {
		const byName = buildCheckIndex(config.commands);
		for (const r of treeReceipts) {
			const entry = byName.get(r.checkName);
			if (!entry || typeof entry.item.command !== "string") continue;
			let expectedHash;
			try {
				const fields = normalizeCheckFields(entry.item, r.checkName, entry.stage);
				if (fields.cache === false) continue;
				expectedHash = computeCheckHash({ command: entry.item.command, ...fields });
			} catch {
				continue;
			}
			if (r.commandHash === expectedHash) {
				passedChecksSet.add(r.checkName);
			}
		}
	}

	const passedChecks = [...passedChecksSet];
	const passedStages = [];

	if (config) {
		for (const stage of Object.keys(config.commands)) {
			const items = config.commands[stage];
			if (!Array.isArray(items) || items.length === 0) continue;
			let steps;
			try {
				steps = resolveSteps(config, { stage });
			} catch {
				continue;
			}
			if (steps.length > 0 && steps.every((s) => passedChecksSet.has(s.name))) {
				passedStages.push(stage);
			}
		}
	}

	return {
		treeHash: tree.hash,
		shortHash: tree.shortHash,
		passedChecks,
		passedStages,
		...(configError ? { configError } : {}),
	};
}

// ---------------------------------------------------------------------------
// Command execution & runner
// ---------------------------------------------------------------------------

const activeChildren = new Set();

function appendBounded(buf, chunk) {
	const combined = buf + chunk;
	if (combined.length <= MAX_CAPTURED_OUTPUT_CHARS) return combined;
	return combined.slice(-MAX_CAPTURED_OUTPUT_CHARS);
}

function tailOutput(text, maxChars = JSON_TAIL_CHARS) {
	if (!text) return "";
	if (text.length <= maxChars) return text;
	return text.slice(-maxChars);
}

function killProcessTree(child, signal) {
	if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
		try {
			process.kill(-child.pid, signal);
			return;
		} catch {
			// Fall back to direct child kill if process group is gone
		}
	}
	try {
		child.kill(signal);
	} catch {
		// Ignore if child already exited
	}
}

function executeShellCommand(command, { cwd, env, timeoutMs, capture }) {
	return new Promise((resolve) => {
		const start = Date.now();
		let timedOut = false;
		let stdout = "";
		let stderr = "";

		const spawnWithShell = (shellBin, shellArgs) => {
			let settled = false;
			const child = spawn(shellBin, shellArgs, {
				cwd,
				env: env ? { ...process.env, ...env } : process.env,
				detached: process.platform !== "win32",
				stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
			});
			activeChildren.add(child);

			let timer = null;
			let killTimer = null;
			if (timeoutMs > 0) {
				timer = setTimeout(() => {
					timedOut = true;
					killProcessTree(child, "SIGTERM");
					killTimer = setTimeout(() => {
						killProcessTree(child, "SIGKILL");
					}, 1500);
					killTimer.unref?.();
				}, timeoutMs);
				timer.unref?.();
			}

			if (capture) {
				child.stdout?.on("data", (chunk) => {
					stdout = appendBounded(stdout, chunk.toString("utf8"));
				});
				child.stderr?.on("data", (chunk) => {
					stderr = appendBounded(stderr, chunk.toString("utf8"));
				});
			}

			child.on("error", (err) => {
				if (settled) return;
				settled = true;
				activeChildren.delete(child);
				if (timer) clearTimeout(timer);
				if (killTimer) clearTimeout(killTimer);
				if (err && err.code === "ENOENT" && shellBin === "bash") {
					spawnWithShell("sh", ["-c", command]);
					return;
				}
				resolve({
					exitCode: 1,
					durationMs: Date.now() - start,
					timedOut,
					stdout,
					stderr: stderr || err.message,
				});
			});

			child.on("close", (code, signal) => {
				if (settled) return;
				settled = true;
				activeChildren.delete(child);
				if (timer) clearTimeout(timer);
				if (killTimer) clearTimeout(killTimer);
				resolve({
					exitCode: timedOut ? 124 : (code ?? (signal ? 1 : 0)),
					durationMs: Date.now() - start,
					timedOut,
					stdout,
					stderr,
				});
			});
		};

		spawnWithShell("bash", ["-lc", command]);
	});
}

export async function runQualityGate(options = {}) {
	const {
		stage,
		check,
		cwd = process.cwd(),
		configPath,
		noCache = false,
		keepGoing = false,
		json = false,
	} = options;

	const config = loadQualityConfig(cwd, configPath);
	const steps = resolveSteps(config, { stage, check });
	let tree = computeTreeHash(cwd);
	const receipts = tree ? readReceipts(tree.gitDir) : [];
	const runCwd = tree?.repoRoot ?? path.resolve(cwd || process.cwd());

	// Pre-validate all working_directory values before running any check
	const resolvedStepCwds = new Map();
	for (const step of steps) {
		resolvedStepCwds.set(step.name, resolveWorkingDirectory(runCwd, step.workingDirectory, step.name));
	}

	const onSignal = (signal) => {
		for (const child of activeChildren) {
			killProcessTree(child, "SIGTERM");
		}
		process.exit(signal === "SIGINT" ? 130 : 143);
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	const results = [];
	let ok = true;

	try {
		for (const step of steps) {
			const commandHash = computeCheckHash(step);
			const hit = !noCache && step.cache !== false && tree
				? findMatchingReceipt(receipts, tree.hash, step.name, commandHash)
				: null;

			if (hit) {
				if (!json) {
					console.log(`[receipt HIT] ${step.name} (tree ${tree.shortHash}) — skipped`);
				}
				results.push({
					name: step.name,
					stage: step.stage,
					status: "hit",
					exitCode: 0,
					durationMs: 0,
				});
				continue;
			}

			if (!json) {
				console.log(`[run] ${step.name} (${step.stage})`);
			}
			const execRes = await executeShellCommand(step.command, {
				cwd: resolvedStepCwds.get(step.name),
				env: step.environment,
				timeoutMs: step.timeoutSeconds * 1000,
				capture: json,
			});

			if (execRes.exitCode === 0) {
				if (tree) {
					const postTree = computeTreeHash(cwd);
					if (postTree && postTree.hash === tree.hash) {
						if (step.cache !== false) {
							const newReceipt = {
								treeHash: tree.hash,
								checkName: step.name,
								commandHash,
								stage: step.stage,
								passedAt: new Date().toISOString(),
								durationMs: execRes.durationMs,
							};
							try {
								recordReceipt(tree.gitDir, newReceipt);
								receipts.push(newReceipt);
							} catch (err) {
								const msg = err instanceof Error ? err.message : String(err);
								console.error(`[quality-gate] warning: failed to write receipt to ${tree.gitDir}: ${msg}`);
							}
						}
					} else if (postTree) {
						// Advance tree hash so subsequent steps cannot hit stale pre-mutation receipts.
						tree = postTree;
					}
				}
				results.push({
					name: step.name,
					stage: step.stage,
					status: "passed",
					exitCode: 0,
					durationMs: execRes.durationMs,
				});
			} else {
				const isRequired = step.required !== false;
				if (isRequired) {
					ok = false;
				}
				if (tree && (keepGoing || !isRequired)) {
					const postTree = computeTreeHash(cwd);
					if (postTree) tree = postTree;
				}
				if (!json) {
					if (execRes.timedOut) {
						console.error(`[timeout] ${step.name} exceeded ${step.timeoutSeconds}s`);
					}
					if (!isRequired) {
						console.error(`[warn] optional check ${step.name} failed (exit ${execRes.exitCode})`);
					}
				}
				const entry = {
					name: step.name,
					stage: step.stage,
					status: execRes.timedOut ? "timeout" : "failed",
					exitCode: execRes.exitCode,
					durationMs: execRes.durationMs,
					...(isRequired ? {} : { required: false }),
					...(json
						? {
								stdout: tailOutput(execRes.stdout),
								stderr: tailOutput(execRes.stderr),
							}
						: {}),
				};
				results.push(entry);
				if (isRequired && !keepGoing) break;
			}
		}
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}

	return {
		ok,
		treeHash: tree?.hash ?? null,
		shortHash: tree?.shortHash ?? null,
		results,
	};
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function usage() {
	return `usage: node tools/quality-gate.mjs [options]

  --stage <name>     run all checks in a quality.yaml stage (e.g. lint, full_test, final_gate)
  --check <name>     run specific check name(s), comma-separated or repeated
  --cwd <dir>        working directory (default: current directory)
  --config <path>    path to quality.yaml (default: <cwd>/.agent/quality.yaml)
  --no-cache         ignore cached receipts and force re-run
  --keep-going       continue running remaining checks after a failure
  --status           print passing checks/stages for the current tree hash
  --list             list stages and checks from quality.yaml
  --json             emit machine-readable JSON output
  -h, --help         show this help
`;
}

function parseCliArgs(argv) {
	const args = {
		checks: [],
		cwd: process.cwd(),
		noCache: false,
		keepGoing: false,
		status: false,
		list: false,
		json: false,
		help: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const next = () => {
			const val = argv[++i];
			if (val === undefined) throw new Error(`${arg} requires a value`);
			return val;
		};
		switch (arg) {
			case "--stage": args.stage = next(); break;
			case "--check": args.checks.push(next()); break;
			case "--cwd": args.cwd = path.resolve(next()); break;
			case "--config": args.configPath = next(); break;
			case "--no-cache": args.noCache = true; break;
			case "--keep-going": args.keepGoing = true; break;
			case "--status": args.status = true; break;
			case "--list": args.list = true; break;
			case "--json": args.json = true; break;
			case "-h":
			case "--help": args.help = true; break;
			default:
				throw new Error(`Unknown argument: ${arg}`);
		}
	}
	return args;
}

async function main() {
	const args = parseCliArgs(process.argv.slice(2));
	if (args.help) {
		process.stdout.write(usage());
		return;
	}

	if (args.list) {
		const config = loadQualityConfig(args.cwd, args.configPath);
		const stages = {};
		for (const [stageName, items] of Object.entries(config.commands)) {
			if (!Array.isArray(items) || items.length === 0) continue;
			stages[stageName] = resolveSteps(config, { stage: stageName }).map((s) => ({
				name: s.name,
				stage: s.stage,
				timeoutSeconds: s.timeoutSeconds,
			}));
		}
		if (args.json) {
			console.log(JSON.stringify({ configPath: config.configPath, stages }, null, 2));
		} else {
			for (const [stageName, steps] of Object.entries(stages)) {
				console.log(`${stageName}:`);
				for (const s of steps) {
					console.log(`  - ${s.name} (${s.timeoutSeconds}s)`);
				}
			}
		}
		return;
	}

	if (args.status) {
		const status = getReceiptStatus(args.cwd, { configPath: args.configPath });
		if (args.json) {
			console.log(JSON.stringify(status, null, 2));
		} else if (!status) {
			console.log("Not inside a git repository.");
		} else {
			console.log(`tree: ${status.shortHash}`);
			console.log(`passed stages: ${status.passedStages.length ? status.passedStages.join(", ") : "(none)"}`);
			console.log(`passed checks: ${status.passedChecks.length ? status.passedChecks.join(", ") : "(none)"}`);
		}
		return;
	}

	const summary = await runQualityGate({
		stage: args.stage,
		check: args.checks,
		cwd: args.cwd,
		configPath: args.configPath,
		noCache: args.noCache,
		keepGoing: args.keepGoing,
		json: args.json,
	});

	if (args.json) {
		console.log(JSON.stringify(summary, null, 2));
	}
	if (!summary.ok) {
		process.exitCode = 1;
	}
}

const isMain = (() => {
	if (!process.argv[1]) return false;
	try {
		return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
	}
})();

if (isMain) {
	main().catch((err) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exitCode = 1;
	});
}
