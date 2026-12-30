#!/usr/bin/env node
// Zero-dependency quality-gate runner with deterministic git tree-hash receipts.
//
// Reads `.agent/quality.yaml` (reusable-coding-quality v1), hashes the current
// git HEAD + working tree + untracked files, and caches passing check receipts
// in `<gitDir>/quality-gate-receipts.json` (isolated per worktree).

import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildExactGroupCounts, computeExactCounts, validateReceiptForReuse } from "./shadow-counts.mjs";
import { MAX_SHADOW_CAPTURE_BYTES, SHADOW_CAPTURE_FD_ENV } from "./shadow-reporter.mjs";
import { formatVerificationLines } from "./verification-view.mjs";

export const RECEIPTS_FILENAME = "quality-gate-receipts.json";
export const ENV_KEY_FILENAME = "quality-gate-env-key";
export const MAX_RECEIPTS = 64;
export const DEFAULT_TIMEOUT_SECONDS = 300;
const ENV_KEY_BYTES = 32;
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

	let requireExecutedTests = false;
	if (item.require_executed_tests !== undefined) {
		if (typeof item.require_executed_tests !== "boolean") {
			throw new Error(`Invalid require_executed_tests for check "${name}" in stage "${stage}": expected boolean`);
		}
		requireExecutedTests = item.require_executed_tests;
	}

	return {
		timeoutSeconds,
		workingDirectory,
		environment,
		required,
		requireExecutedTests,
	};
}

function effectiveEnvironment(environment) {
	const effective = { ...process.env, ...(environment ?? {}) };
	// Node's test-runner marker makes nested `node --test` runs skip files silently.
	delete effective.NODE_TEST_CONTEXT;
	return effective;
}

function digestEffectiveEnvironment(environment, key) {
	const effective = effectiveEnvironment(environment);
	const sortedKeys = Object.keys(effective).sort();
	const entries = sortedKeys.map((name) => [name, String(effective[name])]);
	return crypto.createHmac("sha256", key).update(JSON.stringify(entries)).digest("hex");
}

function computeCheckHash({ command, timeoutSeconds, workingDirectory, environment, requireExecutedTests, envKey }) {
	const sortedEnv =
		environment && Object.keys(environment).length > 0
			? Object.fromEntries(Object.entries(environment).sort(([a], [b]) => a.localeCompare(b)))
			: null;
	const effectiveEnvDigest = digestEffectiveEnvironment(environment, envKey);
	return sha256(
		JSON.stringify({
			command: command.trim(),
			timeoutSeconds: timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
			workingDirectory: workingDirectory ?? ".",
			environment: sortedEnv,
			...(requireExecutedTests === true ? { requireExecutedTests: true } : {}),
			effectiveEnvDigest,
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

function receiptLockPath(gitDir) {
	return path.join(gitDir, "quality-gate-receipts.lock");
}

function sleepSync(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const RECEIPT_LOCK_TIMEOUT_MS = 2000;
const RECEIPT_LOCK_RETRY_MS = 25;
const RECEIPT_LOCK_INVALID_GRACE_MS = 2000;
const ENV_KEY_RETRY_BUDGET_MS = 300;
const RECORD_CLAIM_STALE_MS = 1000;
const LIVE_SOCKET_MAX_PATH_BYTES = 100;
const LIVE_SOCKET_PROBE_TIMEOUT_MS = 150;

function isProcessAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		if (err && err.code === "EPERM") return true;
		return false;
	}
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function liveSocketPathFor(filePath) {
	const socketPath = `${filePath}.live`;
	if (Buffer.byteLength(socketPath, "utf8") > LIVE_SOCKET_MAX_PATH_BYTES) return null;
	return socketPath;
}

function probeLiveSocket(socketPath, timeoutMs = LIVE_SOCKET_PROBE_TIMEOUT_MS) {
	if (!socketPath) return Promise.resolve(false);
	return new Promise((resolve) => {
		let settled = false;
		let socket = null;
		const done = (alive) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (socket) {
				try {
					socket.destroy();
				} catch {
					// ignore destroy error
				}
			}
			resolve(alive);
		};
		const timer = setTimeout(() => done(false), timeoutMs);
		try {
			socket = net.createConnection({ path: socketPath });
			socket.once("connect", () => done(true));
			socket.once("error", () => done(false));
			socket.once("timeout", () => done(false));
		} catch {
			done(false);
		}
	});
}

function listenUnixSocket(socketPath) {
	return new Promise((resolve) => {
		const server = net.createServer((socket) => {
			try {
				socket.end();
			} catch {
				// ignore close error
			}
		});
		let settled = false;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			resolve(value);
		};
		server.once("error", (error) => {
			try {
				server.close();
			} catch {
				// ignore close error
			}
			finish({ server: null, error, path: socketPath });
		});
		server.listen(socketPath, () => {
			let stat = null;
			try {
				stat = fs.lstatSync(socketPath);
			} catch {
				// ignore stat error
			}
			finish({
				server,
				path: socketPath,
				ino: stat ? stat.ino : null,
				dev: stat ? stat.dev : null,
			});
		});
	});
}

function unlinkSymlinkOnly(symlinkPath) {
	try {
		const stat = fs.lstatSync(symlinkPath);
		if (stat.isSymbolicLink()) fs.unlinkSync(symlinkPath);
	} catch {
		// Symlink already gone or could not be removed.
	}
}

async function liveSocketPathIsAlive(socketPath) {
	if (!socketPath) return false;
	let stat;
	try {
		stat = fs.lstatSync(socketPath);
	} catch {
		return false;
	}
	if (stat.isSymbolicLink()) {
		unlinkSymlinkOnly(socketPath);
		return false;
	}
	if (!stat.isSocket()) return false;
	return await probeLiveSocket(socketPath);
}

async function acquireLiveSocket(socketPath) {
	for (let attempt = 0; attempt < 2; attempt++) {
		const res = await listenUnixSocket(socketPath);
		if (res.server) return { live: res };
		if (res.error && (res.error.code === "EADDRINUSE" || res.error.code === "EEXIST")) {
			let stat;
			try {
				stat = fs.lstatSync(socketPath);
			} catch {
				// Socket disappeared or could not be inspected; retry listen.
				continue;
			}
			if (stat.isSymbolicLink()) {
				unlinkSymlinkOnly(socketPath);
				continue;
			}
			if (stat.isDirectory()) return { unavailable: true };
			if (stat.isSocket() && (await probeLiveSocket(socketPath))) return { busy: true };
			try {
				fs.rmSync(socketPath, { force: true });
			} catch {
				// Could not remove stale socket; retry listen.
			}
			continue;
		}
		return { unavailable: true };
	}
	return { busy: true };
}

async function closeLiveSocket(live) {
	if (!live || !live.server) return;
	await new Promise((resolve) => {
		try {
			if (typeof live.server.closeAllConnections === "function") live.server.closeAllConnections();
		} catch {
			// ignore close error
		}
		try {
			live.server.close(() => resolve());
		} catch {
			resolve();
		}
	});
	if (!live.path) return;
	try {
		const stat = fs.lstatSync(live.path);
		if (live.ino !== null && live.dev !== null && stat.ino === live.ino && stat.dev === live.dev) {
			fs.rmSync(live.path, { force: true });
		}
	} catch {
		// ignore cleanup error
	}
}

function readLockHolder(filePath) {
	const missingRecord = {
		missing: true,
		valid: false,
		pid: null,
		token: null,
		socket: null,
		raw: null,
		signature: null,
		mtimeMs: 0,
		sourcePath: filePath,
		symlink: false,
	};
	let lst;
	try {
		lst = fs.lstatSync(filePath);
	} catch (err) {
		if (err && err.code === "ENOENT") return missingRecord;
		return { ...missingRecord, missing: false };
	}
	if (lst.isSymbolicLink()) {
		let target = "";
		try {
			target = fs.readlinkSync(filePath);
		} catch {
			// Treat an unreadable link target as an empty target.
		}
		return {
			missing: false,
			valid: false,
			pid: null,
			token: null,
			socket: null,
			raw: null,
			signature: sha256(`symlink:${lst.dev}:${lst.ino}:${lst.mtimeMs}:${target}`),
			mtimeMs: lst.mtimeMs,
			sourcePath: filePath,
			symlink: true,
		};
	}
	if (!lst.isFile()) {
		return {
			missing: false,
			valid: false,
			pid: null,
			token: null,
			socket: null,
			raw: null,
			signature: sha256(`nonfile:${lst.dev}:${lst.ino}:${lst.mtimeMs}:${lst.mode}`),
			mtimeMs: lst.mtimeMs,
			sourcePath: filePath,
			symlink: false,
		};
	}
	let fd;
	try {
		fd = fs.openSync(filePath, "r");
	} catch (err) {
		if (err && err.code === "ENOENT") return missingRecord;
		return { ...missingRecord, missing: false };
	}
	try {
		const stat = fs.fstatSync(fd);
		const raw = fs.readFileSync(fd, "utf8");
		const base = {
			missing: false,
			raw,
			signature: sha256(raw),
			mtimeMs: stat.mtimeMs,
			sourcePath: filePath,
			symlink: false,
		};
		const trimmed = raw.trim();
		if (trimmed.startsWith("{")) {
			try {
				const data = JSON.parse(trimmed);
				if (
					data &&
					typeof data === "object" &&
					Number.isSafeInteger(data.pid) &&
					data.pid > 0 &&
					typeof data.token === "string" &&
					data.token.length > 0
				) {
					return {
						...base,
						valid: true,
						pid: data.pid,
						token: data.token,
						socket: typeof data.socket === "string" && data.socket.length > 0 ? data.socket : null,
					};
				}
			} catch {
				// Invalid JSON falls through to an invalid lock record.
			}
			return { ...base, valid: false, pid: null, token: null, socket: null };
		}
		if (/^\d+$/.test(trimmed)) {
			const pid = Number(trimmed);
			if (Number.isSafeInteger(pid) && pid > 0) {
				return { ...base, valid: true, pid, token: null, socket: null };
			}
		}
		return { ...base, valid: false, pid: null, token: null, socket: null };
	} catch {
		return {
			missing: false,
			valid: false,
			pid: null,
			token: null,
			socket: null,
			raw: null,
			signature: null,
			mtimeMs: 0,
			sourcePath: filePath,
			symlink: false,
		};
	} finally {
		try {
			fs.closeSync(fd);
		} catch {
			// ignore close error
		}
	}
}

function writeTempFileBeside(filePath, content) {
	const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
	try {
		fs.writeFileSync(tmpPath, content, { mode: 0o600, flag: "wx" });
		try {
			fs.chmodSync(tmpPath, 0o600);
		} catch {
			// Best-effort mode enforcement; creation already requested 0600.
		}
		return tmpPath;
	} catch (err) {
		try {
			fs.rmSync(tmpPath, { force: true });
		} catch {
			// ignore cleanup error
		}
		throw err;
	}
}

function publishFileExclusive(filePath, content) {
	const tmpPath = writeTempFileBeside(filePath, content);
	try {
		fs.linkSync(tmpPath, filePath);
		return true;
	} catch (err) {
		if (err && err.code === "EEXIST") return false;
		throw err;
	} finally {
		try {
			fs.rmSync(tmpPath, { force: true });
		} catch {
			// ignore cleanup error
		}
	}
}

function ownerRecord(socketPath = null) {
	const token = crypto.randomBytes(12).toString("hex");
	const data = { pid: process.pid, token };
	if (socketPath) data.socket = socketPath;
	return { token, content: JSON.stringify(data) + "\n" };
}

function takeIfSignatureMatches(filePath, expectedSignature) {
	if (!expectedSignature) return { removed: false };
	let stat;
	try {
		stat = fs.lstatSync(filePath);
	} catch {
		return { removed: false };
	}
	const isSymlink = stat.isSymbolicLink();
	if (!stat.isFile() && !isSymlink) return { removed: false };
	let linkTarget = null;
	if (isSymlink) {
		try {
			linkTarget = fs.readlinkSync(filePath);
		} catch {
			return { removed: false };
		}
	}
	const tombstone = `${filePath}.reap.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
	try {
		fs.renameSync(filePath, tombstone);
	} catch {
		return { removed: false };
	}
	const moved = readLockHolder(tombstone);
	if (moved.signature !== expectedSignature) {
		// A different generation appeared between the check and the move. Put it back and never delete it.
		let restored = false;
		try {
			if (linkTarget !== null) fs.symlinkSync(linkTarget, filePath);
			else fs.linkSync(tombstone, filePath);
			restored = true;
		} catch {
			// Leave the tombstone intact if the path was already re-occupied.
		}
		if (restored) {
			try {
				fs.rmSync(tombstone, { force: true });
			} catch {
				// ignore cleanup error
			}
		}
		return { removed: false, restored };
	}
	try {
		fs.rmSync(tombstone, { force: true });
	} catch {
		// ignore cleanup error
	}
	return { removed: true };
}

function releaseOwnedRecord(record) {
	if (!record || !record.path || !record.token) return;
	const holder = readLockHolder(record.path);
	if (
		holder.missing ||
		!holder.valid ||
		holder.pid !== process.pid ||
		holder.token !== record.token
	) {
		return;
	}
	takeIfSignatureMatches(record.path, holder.signature);
}

function acquireRecordClaim(filePath, signature, deadline) {
	const claimPath = `${filePath}.claim-${sha256(String(signature)).slice(0, 16)}`;
	for (;;) {
		const owner = ownerRecord();
		if (publishFileExclusive(claimPath, owner.content)) {
			return { path: claimPath, token: owner.token };
		}
		const holder = readLockHolder(claimPath);
		if (holder.missing) {
			if (Date.now() >= deadline) return null;
			sleepSync(Math.min(RECEIPT_LOCK_RETRY_MS, Math.max(1, deadline - Date.now())));
			continue;
		}
		if (holder.symlink) {
			const result = takeIfSignatureMatches(claimPath, holder.signature);
			if (result.removed) continue;
			if (Date.now() >= deadline) return null;
			sleepSync(Math.min(RECEIPT_LOCK_RETRY_MS, Math.max(1, deadline - Date.now())));
			continue;
		}
		if (holder.valid && holder.pid !== null && isProcessAlive(holder.pid)) {
			if (Date.now() >= deadline) return null;
			sleepSync(Math.min(RECEIPT_LOCK_RETRY_MS, Math.max(1, deadline - Date.now())));
			continue;
		}
		const now = Date.now();
		if (holder.mtimeMs && now - holder.mtimeMs >= RECORD_CLAIM_STALE_MS) {
			const check = readLockHolder(claimPath);
			if (check.missing) continue;
			if (check.signature === holder.signature) {
				const result = takeIfSignatureMatches(claimPath, holder.signature);
				if (result.removed) continue;
			}
		}
		if (Date.now() >= deadline) return null;
		sleepSync(Math.min(RECEIPT_LOCK_RETRY_MS, Math.max(1, deadline - Date.now())));
	}
}

async function removeStaleRecord(filePath, observed, deadline, isStale) {
	if (!observed.signature) return false;
	const claim = acquireRecordClaim(filePath, observed.signature, deadline);
	if (!claim) return false;
	try {
		const current = readLockHolder(filePath);
		if (current.missing || current.signature !== observed.signature) return false;
		if (!(await isStale(current, Date.now()))) return false;
		const result = takeIfSignatureMatches(filePath, observed.signature);
		return result.removed === true;
	} finally {
		releaseOwnedRecord(claim);
	}
}

async function isLockHolderStale(holder, now) {
	if (holder.missing) return false;
	if (holder.symlink) return true;
	if (holder.valid && holder.pid !== null) {
		if (isProcessAlive(holder.pid)) return false;
		// Never probe a socket path taken from the lock JSON; only the derived
		// <lockPath>.live path can prove a same-namespace holder is alive.
		const derived = liveSocketPathFor(holder.sourcePath);
		if (derived && (await liveSocketPathIsAlive(derived))) return false;
		return true;
	}
	return now - holder.mtimeMs >= RECEIPT_LOCK_INVALID_GRACE_MS;
}

function warnReceiptLockSkipped(holder) {
	const holderLabel = holder && holder.valid && holder.pid !== null ? `pid ${holder.pid}` : "another process";
	console.error(
		`[quality-gate] warning: receipt lock held by ${holderLabel}; skipping receipt write`,
	);
}

function warnReceiptLockUnavailable() {
	console.error("[quality-gate] warning: receipt lock unavailable; skipping receipt write");
}

async function acquireReceiptLock(gitDir, deadline = Date.now() + RECEIPT_LOCK_TIMEOUT_MS) {
	const lockPath = receiptLockPath(gitDir);
	const livePath = liveSocketPathFor(lockPath);
	for (;;) {
		const holder = readLockHolder(lockPath);
		if (!holder.missing) {
			if (await isLockHolderStale(holder, Date.now())) {
				const removed = await removeStaleRecord(lockPath, holder, deadline, isLockHolderStale);
				if (removed) continue;
				const remaining = deadline - Date.now();
				if (remaining <= 0) {
					warnReceiptLockSkipped(holder);
					return null;
				}
				await sleep(Math.min(RECEIPT_LOCK_RETRY_MS, remaining));
				continue;
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				warnReceiptLockSkipped(holder);
				return null;
			}
			await sleep(Math.min(RECEIPT_LOCK_RETRY_MS, remaining));
			continue;
		}

		if (Date.now() >= deadline) {
			const current = readLockHolder(lockPath);
			if (!current.missing) warnReceiptLockSkipped(current);
			else warnReceiptLockUnavailable();
			return null;
		}

		let live = null;
		if (livePath) {
			const acquired = await acquireLiveSocket(livePath);
			if (acquired.live) {
				live = acquired.live;
			} else if (acquired.busy) {
				const remaining = deadline - Date.now();
				if (remaining <= 0) {
					const current = readLockHolder(lockPath);
					if (!current.missing) warnReceiptLockSkipped(current);
					else warnReceiptLockUnavailable();
					return null;
				}
				await sleep(Math.min(RECEIPT_LOCK_RETRY_MS, remaining));
				continue;
			}
		}

		const owner = ownerRecord(live ? livePath : null);
		if (publishFileExclusive(lockPath, owner.content)) {
			return { path: lockPath, token: owner.token, live };
		}
		// Another writer published first; release our socket before inspecting the lock.
		await closeLiveSocket(live);
		const after = readLockHolder(lockPath);
		if (after.missing) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				warnReceiptLockUnavailable();
				return null;
			}
			await sleep(Math.min(RECEIPT_LOCK_RETRY_MS, remaining));
			continue;
		}
		if (await isLockHolderStale(after, Date.now())) {
			await removeStaleRecord(lockPath, after, deadline, isLockHolderStale);
			continue;
		}
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			warnReceiptLockSkipped(after);
			return null;
		}
		await sleep(Math.min(RECEIPT_LOCK_RETRY_MS, remaining));
	}
}

async function releaseReceiptLock(lock) {
	releaseOwnedRecord(lock);
	await closeLiveSocket(lock && lock.live);
}

function readEnvKeyFile(keyPath) {
	let lst;
	try {
		lst = fs.lstatSync(keyPath);
	} catch (err) {
		if (err && err.code === "ENOENT") {
			return { missing: true, error: false, invalid: false, replaceable: false, bytes: null, length: 0, mtimeMs: 0, signature: null };
		}
		return { missing: false, error: true, invalid: false, replaceable: false, bytes: null, length: 0, mtimeMs: 0, signature: null };
	}
	if (lst.isSymbolicLink()) {
		let target = "";
		try {
			target = fs.readlinkSync(keyPath);
		} catch {
			// Treat unreadable link text as an invalid replaceable entry.
		}
		return {
			missing: false,
			error: false,
			invalid: true,
			replaceable: true,
			bytes: null,
			length: 0,
			mtimeMs: lst.mtimeMs,
			signature: sha256(`symlink:${target}`),
		};
	}
	if (!lst.isFile()) {
		return {
			missing: false,
			error: true,
			invalid: false,
			replaceable: false,
			bytes: null,
			length: 0,
			mtimeMs: lst.mtimeMs,
			signature: sha256(`nonfile:${lst.dev}:${lst.ino}:${lst.mtimeMs}`),
		};
	}
	const lstatSignature = sha256(`lstat:${lst.dev}:${lst.ino}:${lst.mtimeMs}:${lst.size}:${lst.mode}`);
	let fd;
	try {
		fd = fs.openSync(keyPath, "r");
	} catch {
		return {
			missing: false,
			error: true,
			invalid: false,
			replaceable: true,
			bytes: null,
			length: 0,
			mtimeMs: lst.mtimeMs,
			signature: lstatSignature,
		};
	}
	try {
		const stat = fs.fstatSync(fd);
		const bytes = fs.readFileSync(fd);
		if (bytes.length !== ENV_KEY_BYTES) {
			return {
				missing: false,
				error: false,
				invalid: true,
				replaceable: true,
				bytes,
				length: bytes.length,
				mtimeMs: stat.mtimeMs,
				signature: sha256(bytes),
			};
		}
		return {
			missing: false,
			error: false,
			invalid: false,
			replaceable: false,
			bytes,
			length: bytes.length,
			mtimeMs: stat.mtimeMs,
			signature: sha256(bytes),
		};
	} catch {
		return {
			missing: false,
			error: true,
			invalid: false,
			replaceable: true,
			bytes: null,
			length: 0,
			mtimeMs: lst.mtimeMs,
			signature: lstatSignature,
		};
	} finally {
		try {
			fs.closeSync(fd);
		} catch {
			// ignore close error
		}
	}
}

function loadOrCreateEnvKey(gitDir) {
	try {
		return loadOrCreateEnvKeyInner(gitDir);
	} catch {
		return null;
	}
}

function loadOrCreateEnvKeyInner(gitDir) {
	const keyPath = path.join(gitDir, ENV_KEY_FILENAME);
	const deadline = Date.now() + ENV_KEY_RETRY_BUDGET_MS;
	for (;;) {
		const existing = readEnvKeyFile(keyPath);
		if (!existing.missing && !existing.error && !existing.invalid && existing.length === ENV_KEY_BYTES) {
			return existing.bytes;
		}
		if (Date.now() >= deadline) return null;
		if (existing.missing) {
			const fresh = crypto.randomBytes(ENV_KEY_BYTES);
			if (publishFileExclusive(keyPath, fresh)) return fresh;
			const remaining = deadline - Date.now();
			if (remaining <= 0) return null;
			sleepSync(Math.min(RECEIPT_LOCK_RETRY_MS, Math.max(1, remaining)));
			continue;
		}
		if (!existing.replaceable) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) return null;
			sleepSync(Math.min(RECEIPT_LOCK_RETRY_MS, Math.max(1, remaining)));
			continue;
		}

		// Dangling symlinks, unreadable files and wrong-length files are replaced under a claim.
		if (existing.signature) {
			const claim = acquireRecordClaim(keyPath, `key:${existing.signature}`, deadline);
			if (claim) {
				let outcome = null;
				try {
					const current = readEnvKeyFile(keyPath);
					if (!current.missing && !current.error && !current.invalid && current.length === ENV_KEY_BYTES) {
						outcome = current.bytes;
					} else if (current.missing) {
						const fresh = crypto.randomBytes(ENV_KEY_BYTES);
						if (publishFileExclusive(keyPath, fresh)) outcome = fresh;
					} else if (current.replaceable && current.signature === existing.signature) {
						try {
							fs.rmSync(keyPath, { force: true });
						} catch {
							// Replacement impossible; fall through to retry until the deadline.
						}
						const fresh = crypto.randomBytes(ENV_KEY_BYTES);
						if (publishFileExclusive(keyPath, fresh)) outcome = fresh;
					}
				} finally {
					releaseOwnedRecord(claim);
				}
				if (outcome) return outcome;
			}
		}
		const remaining = deadline - Date.now();
		if (remaining <= 0) return null;
		sleepSync(Math.min(RECEIPT_LOCK_RETRY_MS, Math.max(1, remaining)));
	}
}

function filterValidReceipts(receipts) {
	return receipts.filter(
		(r) =>
			r &&
			typeof r.treeHash === "string" &&
			typeof r.checkName === "string" &&
			typeof r.commandHash === "string",
	);
}

function readReceiptsState(gitDir) {
	const file = receiptsFilePath(gitDir);
	let raw;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch (err) {
		if (err && err.code === "ENOENT") return { status: "missing", receipts: [] };
		return { status: "corrupt", receipts: [] };
	}
	let data;
	try {
		data = JSON.parse(raw);
	} catch {
		return { status: "corrupt", receipts: [] };
	}
	if (!data || typeof data !== "object" || !Array.isArray(data.receipts)) {
		return { status: "corrupt", receipts: [] };
	}
	return { status: "valid", receipts: filterValidReceipts(data.receipts) };
}

function readReceipts(gitDir) {
	return readReceiptsState(gitDir).receipts;
}

function nextQuarantinePath(gitDir) {
	const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
	const base = `${receiptsFilePath(gitDir)}.corrupt-${timestamp}`;
	let candidate = base;
	let suffix = 1;
	while (fs.existsSync(candidate)) {
		candidate = `${base}-${suffix++}`;
	}
	return candidate;
}

function quarantineCorruptReceipts(gitDir) {
	const file = receiptsFilePath(gitDir);
	const dest = nextQuarantinePath(gitDir);
	try {
		fs.renameSync(file, dest);
	} catch (err) {
		const code = err && err.code ? err.code : "error";
		throw new Error(`failed to quarantine corrupt receipt file (${code})`);
	}
	console.error(`[quality-gate] warning: corrupt receipt file quarantined as ${path.basename(dest)}`);
	return dest;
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

function receiptMatchesIdentity(r, receipt) {
	return (
		r &&
		r.treeHash === receipt.treeHash &&
		r.checkName === receipt.checkName &&
		r.commandHash === receipt.commandHash
	);
}

async function recordReceipt(gitDir, receipt, { deadline: deadlineOverride = null } = {}) {
	const ownDeadline = Date.now() + RECEIPT_LOCK_TIMEOUT_MS;
	const deadline = Number.isFinite(deadlineOverride) ? Math.min(ownDeadline, deadlineOverride) : ownDeadline;
	for (;;) {
		if (Date.now() >= deadline) {
			console.error("[quality-gate] warning: receipt lock deadline reached; skipping receipt write");
			return false;
		}
		const lock = await acquireReceiptLock(gitDir, deadline);
		if (!lock) return false;
		try {
			const state = readReceiptsState(gitDir);
			let existing;
			if (state.status === "corrupt") {
				quarantineCorruptReceipts(gitDir);
				existing = [];
			} else {
				existing = state.receipts;
			}
			existing = existing.filter((r) => !receiptMatchesIdentity(r, receipt));
			existing.push(receipt);
			writeReceiptsAtomic(gitDir, existing);
		} finally {
			await releaseReceiptLock(lock);
		}

		const after = readReceipts(gitDir);
		if (after.some((r) => receiptMatchesIdentity(r, receipt))) return true;
		if (Date.now() >= deadline) {
			console.error("[quality-gate] warning: receipt lock deadline reached; skipping receipt write");
			return false;
		}
		await sleep(Math.min(RECEIPT_LOCK_RETRY_MS, Math.max(1, deadline - Date.now())));
	}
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
	const envKey = loadOrCreateEnvKey(tree.gitDir);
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

	if (config && envKey) {
		const byName = buildCheckIndex(config.commands);
		for (const r of treeReceipts) {
			const entry = byName.get(r.checkName);
			if (!entry || typeof entry.item.command !== "string") continue;
			let expectedHash;
			let fields;
			try {
				fields = normalizeCheckFields(entry.item, r.checkName, entry.stage);
				expectedHash = computeCheckHash({ command: entry.item.command, ...fields, envKey });
			} catch {
				continue;
			}
			if (r.commandHash !== expectedHash) continue;
			const validation = validateReceiptForReuse(r, {
				treeHash: tree.hash,
				checkName: r.checkName,
				commandHash: expectedHash,
				requireExecutedTests: Boolean(fields.requireExecutedTests),
			});
			if (!validation.reusable) continue;
			passedChecksSet.add(r.checkName);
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

function appendBoundedTracked(buf, chunk, truncated) {
	const next = buf + chunk;
	if (next.length <= MAX_CAPTURED_OUTPUT_CHARS) return { text: next, truncated };
	return { text: next.slice(-MAX_CAPTURED_OUTPUT_CHARS), truncated: true };
}

const COUNT_FIELDS = ["tests", "pass", "fail", "cancelled", "skipped", "todo", "suites"];
const COUNT_FIELD_ALIASES = {
	tests: "tests",
	suites: "suites",
	pass: "pass",
	fail: "fail",
	cancelled: "cancelled",
	skipped: "skipped",
	todo: "todo",
};

function stripAnsi(text) {
	return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

function normalizeCounts(summary) {
	const counts = {};
	for (const key of COUNT_FIELDS) {
		counts[key] = Number.isFinite(summary[key]) ? summary[key] : null;
	}
	return counts;
}

function evaluateExecutedTestContract(countsStatus, counts) {
	if (countsStatus !== "complete" || !counts || typeof counts !== "object") {
		return { ok: false, executed: null, condition: `countsStatus=${countsStatus} (expected complete)` };
	}
	const requiredFields = ["tests", "pass", "fail", "cancelled", "skipped", "todo"];
	const missing = requiredFields.filter((field) => !Number.isFinite(counts[field]));
	if (missing.length > 0) {
		return {
			ok: false,
			executed: null,
			condition: `missing counts: ${missing.join(",")} (must not default to zero)`,
		};
	}
	const executed = counts.tests - counts.skipped - counts.todo - counts.cancelled;
	if (!(counts.tests > 0)) {
		return { ok: false, executed, condition: `tests=${counts.tests} (must be > 0)` };
	}
	if (!(counts.fail === 0)) {
		return { ok: false, executed, condition: `fail=${counts.fail} (must be 0)` };
	}
	if (!(counts.cancelled === 0)) {
		return { ok: false, executed, condition: `cancelled=${counts.cancelled} (must be 0)` };
	}
	if (!(executed > 0)) {
		return {
			ok: false,
			executed,
			condition: `executed=${executed} (must be > 0; tests=${counts.tests} skipped=${counts.skipped} todo=${counts.todo} cancelled=${counts.cancelled})`,
		};
	}
	if (!(counts.pass > 0)) {
		return { ok: false, executed, condition: `pass=${counts.pass} (must be > 0)` };
	}
	return { ok: true, executed, condition: null };
}

// Parses the final summary block emitted by Node's test runner (spec or TAP)
// and by shell suites that print `all N tests passed`. Only the last block is
// used, so duplicated/echoed summaries cannot count a suite twice. Lines are
// scanned as chunks arrive, so a bounded diagnostic tail cannot hide counts.
function createCountsParser() {
	let summary = {};
	let sawField = false;
	const pending = { stdout: "", stderr: "" };

	function applyLine(rawLine) {
		const line = stripAnsi(rawLine).trim();
		if (!line) return;
		let match = line.match(/^all\s+(\d+)\s+tests\s+passed$/i);
		if (match) {
			const n = Number(match[1]);
			summary = { tests: n, pass: n, fail: 0, cancelled: 0, skipped: 0, todo: 0, suites: null };
			sawField = true;
			return;
		}
		match = line.match(/^(?:ℹ|#)\s+(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+([0-9]+(?:\.[0-9]+)?)$/);
		if (!match) return;
		const key = match[1];
		const value = Number(match[2]);
		if (key === "tests") {
			summary = { tests: value };
			sawField = true;
			return;
		}
		if (key === "duration_ms") {
			summary.durationMs = value;
			sawField = true;
			return;
		}
		const alias = COUNT_FIELD_ALIASES[key];
		if (alias) {
			summary[alias] = value;
			sawField = true;
		}
	}

	function push(stream, chunk) {
		pending[stream] += chunk;
		let newline;
		while ((newline = pending[stream].indexOf("\n")) !== -1) {
			const line = pending[stream].slice(0, newline);
			pending[stream] = pending[stream].slice(newline + 1);
			applyLine(line);
		}
		if (pending[stream].length > 8192) {
			pending[stream] = pending[stream].slice(-4096);
		}
	}

	function finish() {
		for (const stream of ["stdout", "stderr"]) {
			if (pending[stream]) applyLine(pending[stream]);
			pending[stream] = "";
		}
		const hasField = Object.keys(summary).length > 0;
		const requiredFields = ["tests", "pass", "fail", "cancelled", "skipped", "todo"];
		const hasRequiredFields = requiredFields.every((field) => Number.isFinite(summary[field]));
		const hasSuites = summary.suites === null || Number.isFinite(summary.suites);
		const complete = hasRequiredFields && hasSuites;
		if (complete) {
			return { counts: normalizeCounts(summary), countsStatus: "complete" };
		}
		if (hasField || sawField) {
			return { counts: normalizeCounts(summary), countsStatus: "partial" };
		}
		return { counts: null, countsStatus: "unknown" };
	}

	return { push, finish };
}

function isLauncherStepCommand(command) {
	return typeof command === "string" && command.includes("run-subagent-tests.mjs");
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

function executeShellCommand(command, { cwd, env, timeoutMs, wrapperDeadlineMs = null, isCancelled = null, captureLauncher = false }) {
	return new Promise((resolve) => {
		const start = Date.now();
		let timedOut = false;
		let timeoutKind = null;
		let stdout = "";
		let stderr = "";
		let stdoutTruncated = false;
		let stderrTruncated = false;
		let launcherCapture = "";
		let launcherCaptureTruncated = false;
		const parser = createCountsParser();
		let parserFinished = false;

		const finish = (payload) => {
			let parsed = { counts: null, countsStatus: "unknown" };
			if (!parserFinished) {
				parserFinished = true;
				parsed = parser.finish();
			}
			const cancelSignal = typeof isCancelled === "function" ? isCancelled() : null;
			const cancelExitCode =
				cancelSignal === "SIGINT" ? 130 : cancelSignal === "SIGTERM" ? 143 : cancelSignal ? 1 : null;
			resolve({
				...payload,
				...(cancelSignal
					? {
						cancelled: true,
						cancelSignal,
						exitCode: payload.timedOut ? 124 : (payload.exitCode ?? cancelExitCode),
					}
					: { cancelled: false, cancelSignal: null }),
				timeoutKind,
				stdoutTruncated,
				stderrTruncated,
				outputTruncated: stdoutTruncated || stderrTruncated,
				counts: parsed.counts,
				countsStatus: parsed.countsStatus,
				...(captureLauncher
					? { launcherCapture: { raw: launcherCapture, truncated: launcherCaptureTruncated } }
					: {}),
			});
		};

		const spawnWithShell = (shellBin, shellArgs) => {
			let settled = false;
			const childEnv = effectiveEnvironment(env);
			if (captureLauncher) childEnv[SHADOW_CAPTURE_FD_ENV] = "3";
			else delete childEnv[SHADOW_CAPTURE_FD_ENV];
			const child = spawn(shellBin, shellArgs, {
				cwd,
				env: childEnv,
				detached: process.platform !== "win32",
				stdio: captureLauncher ? ["ignore", "pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
			});
			activeChildren.add(child);
			if (captureLauncher) {
				child.stdio[3]?.on("data", (chunk) => {
					const text = chunk.toString("utf8");
					if (Buffer.byteLength(launcherCapture, "utf8") + Buffer.byteLength(text, "utf8") > MAX_SHADOW_CAPTURE_BYTES) {
						launcherCaptureTruncated = true;
						return;
					}
					launcherCapture += text;
				});
				child.stdio[3]?.on("error", () => {});
			}

			let suiteTimer = null;
			let wrapperTimer = null;
			let killTimer = null;
			const clearTimers = () => {
				if (suiteTimer) clearTimeout(suiteTimer);
				if (wrapperTimer) clearTimeout(wrapperTimer);
				if (killTimer) clearTimeout(killTimer);
			};
			const armTimeout = (delayMs, kind) => {
				const t = setTimeout(() => {
					if (settled || timedOut) return;
					timedOut = true;
					timeoutKind = kind;
					killProcessTree(child, "SIGTERM");
					killTimer = setTimeout(() => {
						killProcessTree(child, "SIGKILL");
					}, 1500);
					killTimer.unref?.();
				}, Math.max(0, delayMs));
				t.unref?.();
				return t;
			};
			if (timeoutMs > 0) suiteTimer = armTimeout(timeoutMs, "suite");
			if (wrapperDeadlineMs !== null && Number.isFinite(wrapperDeadlineMs)) {
				wrapperTimer = armTimeout(wrapperDeadlineMs - Date.now(), "wrapper");
			}

			child.stdout?.on("data", (chunk) => {
				const text = chunk.toString("utf8");
				parser.push("stdout", text);
				const next = appendBoundedTracked(stdout, text, stdoutTruncated);
				stdout = next.text;
				stdoutTruncated = next.truncated;
			});
			child.stderr?.on("data", (chunk) => {
				const text = chunk.toString("utf8");
				parser.push("stderr", text);
				const next = appendBoundedTracked(stderr, text, stderrTruncated);
				stderr = next.text;
				stderrTruncated = next.truncated;
			});

			child.on("error", (err) => {
				if (settled) return;
				settled = true;
				activeChildren.delete(child);
				clearTimers();
				if (err && err.code === "ENOENT" && shellBin === "bash") {
					spawnWithShell("sh", ["-c", command]);
					return;
				}
				finish({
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
				clearTimers();
				finish({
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

function emptyCountTotals() {
	return { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0, suites: 0, steps: 0 };
}

function addCountTotals(totals, counts) {
	for (const key of COUNT_FIELDS) {
		if (Number.isFinite(counts[key])) totals[key] += counts[key];
	}
	totals.steps += 1;
}

function buildGateSummary(results, { ok, stepCount, wrapperExpired, groupPlan = null, groupResults = null }) {
	const steps = {
		total: results.length,
		required: 0,
		executed: 0,
		cached: 0,
		notRun: 0,
		passed: 0,
		failed: 0,
		timeout: 0,
		wrapperTimeout: 0,
	};
	const counts = {
		executed: emptyCountTotals(),
		cached: emptyCountTotals(),
		unknownSteps: [],
		partialSteps: [],
		truncatedSteps: [],
		cancelledSteps: [],
	};
	const cancelledNames = [];
	const cancelledSignals = new Set();
	let cancelledCount = 0;
	const seen = new Set();
	for (const result of results) {
		if (seen.has(result.name)) continue;
		seen.add(result.name);
		if (result.required !== false) steps.required += 1;
		const isCancelled =
			result.execution === "cancelled" ||
			result.status === "cancelled" ||
			result.outcome === "cancelled" ||
			result.cancelled === true;
		if (result.execution === "executed") steps.executed += 1;
		else if (result.execution === "cached") steps.cached += 1;
		else if (result.execution === "not_run") steps.notRun += 1;
		else if (isCancelled) cancelledCount += 1;
		if (isCancelled) {
			cancelledNames.push(result.name);
			if (typeof result.cancelSignal === "string" && result.cancelSignal) {
				cancelledSignals.add(result.cancelSignal);
			}
		}
		if (result.outcome === "pass") steps.passed += 1;
		else if (result.outcome === "fail") steps.failed += 1;
		else if (result.status === "timeout") steps.timeout += 1;
		else if (result.status === "wrapper_timeout") steps.wrapperTimeout += 1;
		if (result.outputTruncated) counts.truncatedSteps.push(result.name);
		if (result.execution === "not_run") continue;
		if (isCancelled) {
			counts.cancelledSteps.push(result.name);
			continue;
		}
		if (result.countsStatus === "complete" && result.counts) {
			addCountTotals(result.execution === "cached" ? counts.cached : counts.executed, result.counts);
		} else if (result.countsStatus === "partial") {
			counts.partialSteps.push(result.name);
		} else {
			counts.unknownSteps.push(result.name);
		}
	}
	if (cancelledCount > 0) steps.cancelled = cancelledCount;
	const outputTruncated = results.some((result) => result.outputTruncated);
	const incompleteTruncated = results.some(
		(result) => result.outputTruncated && result.countsStatus !== "complete",
	);
	const unresolvedWrapper =
		wrapperExpired || results.some((result) => result.status === "wrapper_timeout" || result.reason === "wrapper_expired");
	const legacy = {
		ok,
		complete:
			!unresolvedWrapper &&
			cancelledCount === 0 &&
			!incompleteTruncated &&
			results.length === stepCount &&
			steps.notRun === 0 &&
			counts.partialSteps.length === 0,
		outputTruncated,
		diagnosticsComplete: !outputTruncated,
		wrapperExpired,
		steps,
		counts,
		cancelled: {
			steps: cancelledCount,
			names: cancelledNames,
			signals: [...cancelledSignals].sort(),
		},
	};
	const hasGroupEvidence = groupPlan !== null || groupResults !== null;
	const groupCounts = hasGroupEvidence
		? buildExactGroupCounts({ plan: groupPlan, results: groupResults })
		: null;
	legacy.exact = computeExactCounts({ results, groups: groupCounts, summary: legacy });
	return legacy;
}
function formatCountTotals(totals) {
	return `tests=${totals.tests} pass=${totals.pass} fail=${totals.fail} cancelled=${totals.cancelled} skipped=${totals.skipped} todo=${totals.todo} steps=${totals.steps}`;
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
		wrapperTimeoutMs = null,
		writeFree = false,
		groupPlan = null,
		groupResults = null,
		captureLauncher = false,
	} = options;
	if (
		wrapperTimeoutMs !== null &&
		(typeof wrapperTimeoutMs !== "number" || !Number.isFinite(wrapperTimeoutMs) || wrapperTimeoutMs <= 0)
	) {
		throw new Error("wrapperTimeoutMs must be a positive number");
	}
	const gateStartedAt = Date.now();
	const wrapperDeadline = wrapperTimeoutMs === null ? null : gateStartedAt + wrapperTimeoutMs;

	const config = loadQualityConfig(cwd, configPath);
	const steps = resolveSteps(config, { stage, check });
	let tree = computeTreeHash(cwd);
	// writeFree is the explicit shadow/experiment boundary: no receipt/env-key
	// reads, no ephemeral key persistence, and no key/receipt/lock/quarantine
	// writes anywhere in gitDir. --no-cache alone is not write-free.
	const receipts = tree && !writeFree ? readReceipts(tree.gitDir) : [];
	const loadedEnvKey = tree && !writeFree ? loadOrCreateEnvKey(tree.gitDir) : null;
	const envKey = loadedEnvKey ?? crypto.randomBytes(ENV_KEY_BYTES);
	const runCwd = tree?.repoRoot ?? path.resolve(cwd || process.cwd());

	// Pre-validate all working_directory values before running any check
	const resolvedStepCwds = new Map();
	for (const step of steps) {
		resolvedStepCwds.set(step.name, resolveWorkingDirectory(runCwd, step.workingDirectory, step.name));
	}

	let cancelledSignal = null;
	let cancelKillTimer = null;
	const cancellationExitCode = (signal) => (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1);
	const onSignal = (signal) => {
		if (cancelledSignal === null) cancelledSignal = signal;
		for (const child of activeChildren) {
			killProcessTree(child, "SIGTERM");
		}
		if (!cancelKillTimer) {
			cancelKillTimer = setTimeout(() => {
				for (const child of activeChildren) {
					killProcessTree(child, "SIGKILL");
				}
			}, 1500);
			cancelKillTimer.unref?.();
		}
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	const results = [];
	const launcherCaptures = [];
	let ok = true;
	let wrapperExpired = false;
	const wrapperHasExpired = () => wrapperDeadline !== null && Date.now() >= wrapperDeadline;
	const expireWrapper = () => {
		wrapperExpired = true;
		ok = false;
	};

	const pushNotRun = (fromIndex, reason) => {
		for (let index = fromIndex; index < steps.length; index++) {
			const pendingStep = steps[index];
			results.push({
				name: pendingStep.name,
				stage: pendingStep.stage,
				required: pendingStep.required !== false,
				status: "not_run",
				execution: "not_run",
				outcome: "not_run",
				reason,
				exitCode: null,
				durationMs: 0,
				timeoutSeconds: pendingStep.timeoutSeconds,
				counts: null,
				countsStatus: "unknown",
				outputTruncated: false,
				stdoutTruncated: false,
				stderrTruncated: false,
			});
		}
	};

	try {
		for (let index = 0; index < steps.length; index++) {
			const step = steps[index];
			if (cancelledSignal !== null) {
				ok = false;
				pushNotRun(index, "cancelled");
				break;
			}
			if (wrapperHasExpired()) {
				expireWrapper();
				pushNotRun(index, "wrapper_expired");
				break;
			}
			const commandHash = computeCheckHash({ ...step, envKey });
			let hit = !writeFree && !noCache && tree
				? findMatchingReceipt(receipts, tree.hash, step.name, commandHash)
				: null;
			let rejectedHitReason = null;
			let hitContract = null;

			if (hit) {
				const hitCounts =
					hit.counts && typeof hit.counts === "object" ? normalizeCounts(hit.counts) : null;
				let hitCountsStatus = "unknown";
				if (hit.countsStatus === "complete" || hit.countsStatus === "partial" || hit.countsStatus === "unknown") {
					hitCountsStatus = hit.countsStatus;
				} else if (hitCounts && Number.isFinite(hitCounts.tests) && Number.isFinite(hitCounts.pass)) {
					// Legacy receipts only stored complete counts.
					hitCountsStatus = "complete";
				}
				if (!hitCounts) hitCountsStatus = "unknown";
				if (step.requireExecutedTests) {
					const explicitStatus =
						hit.countsStatus === "complete"
							? "complete"
							: hit.countsStatus === "partial"
								? "partial"
								: "unknown";
					hitContract = evaluateExecutedTestContract(explicitStatus, hitCounts);
					if (!hitContract.ok) {
						rejectedHitReason = hitContract.condition;
						hit = null;
					}
				}
				if (hit) {
					const validation = validateReceiptForReuse(
						{ ...hit, counts: hitCounts, countsStatus: hitCountsStatus },
						{
							treeHash: tree.hash,
							checkName: step.name,
							commandHash,
							requireExecutedTests: Boolean(step.requireExecutedTests),
							contract: hitContract,
						},
					);
					if (!validation.reusable) {
						rejectedHitReason = validation.reason;
						hit = null;
					}
				}
				if (hit) {
					if (!json) {
						console.log(`[receipt HIT] ${step.name} (tree ${tree.shortHash}) — skipped`);
					}
					const hitOutputTruncated = hit.outputTruncated === true;
					const hitStdoutTruncated = hit.stdoutTruncated === true;
					const hitStderrTruncated = hit.stderrTruncated === true;
					results.push({
						name: step.name,
						stage: step.stage,
						required: step.required !== false,
						status: "hit",
						execution: "cached",
						outcome: "pass",
						exitCode: 0,
						durationMs: 0,
						timeoutSeconds: step.timeoutSeconds,
						...(Number.isFinite(hit.durationMs) ? { cachedDurationMs: hit.durationMs } : {}),
						counts: hitCountsStatus === "unknown" ? null : hitCounts,
						countsStatus: hitCountsStatus,
						...(step.requireExecutedTests
							? { requireExecutedTests: true, executedTests: hitContract?.executed ?? null }
							: {}),
						outputTruncated: hitOutputTruncated,
						stdoutTruncated: hitStdoutTruncated,
						stderrTruncated: hitStderrTruncated,
					});
					continue;
				}
			}

			if (rejectedHitReason) {
				if (!json) {
					const detail =
						hitContract && !hitContract.ok
							? `cached receipt failed require_executed_tests (${rejectedHitReason})`
							: `cached receipt rejected (${rejectedHitReason})`;
					console.log(`[receipt MISS] ${step.name} (tree ${tree.shortHash}) — ${detail}; re-running`);
				}
			}

			if (!json) {
				console.log(`[run] ${step.name} (${step.stage})`);
			}
			// Only the launcher step may inherit the opt-in capture fd/env; every
			// other child runs with the same environment/stdio as the normal gate.
			const captureStepLauncher = captureLauncher && isLauncherStepCommand(step.command);
			const execRes = await executeShellCommand(step.command, {
				cwd: resolvedStepCwds.get(step.name),
				env: step.environment,
				timeoutMs: step.timeoutSeconds * 1000,
				wrapperDeadlineMs: wrapperDeadline,
				isCancelled: () => cancelledSignal,
				captureLauncher: captureStepLauncher,
			});
			if (captureStepLauncher) {
				launcherCaptures.push({
					name: step.name,
					raw: execRes.launcherCapture?.raw ?? "",
					truncated: execRes.launcherCapture?.truncated === true,
				});
			}
			const contract = step.requireExecutedTests
				? evaluateExecutedTestContract(execRes.countsStatus, execRes.counts)
				: { ok: true, executed: null, condition: null };
			const contractFailed = !contract.ok;

			if (execRes.cancelled || cancelledSignal !== null) {
				const isRequired = step.required !== false;
				ok = false;
				const entry = {
					name: step.name,
					stage: step.stage,
					required: isRequired,
					status: "cancelled",
					execution: "cancelled",
					outcome: "cancelled",
					cancelled: true,
					cancelSignal: execRes.cancelSignal ?? cancelledSignal,
					exitCode: cancellationExitCode(execRes.cancelSignal ?? cancelledSignal),
					durationMs: execRes.durationMs,
					timeoutSeconds: step.timeoutSeconds,
					counts: execRes.countsStatus === "unknown" ? null : execRes.counts,
					countsStatus: execRes.countsStatus,
					...(step.requireExecutedTests
						? { requireExecutedTests: true, executedTests: contract.executed }
						: {}),
					outputTruncated: execRes.outputTruncated,
					stdoutTruncated: execRes.stdoutTruncated,
					stderrTruncated: execRes.stderrTruncated,
				};
				results.push(entry);
				if (!json) {
					console.error(
						`[cancelled] ${step.name} interrupted by ${execRes.cancelSignal ?? cancelledSignal}; remaining steps not run`,
					);
				}
				pushNotRun(index + 1, "cancelled");
				break;
			}

			if (execRes.exitCode === 0 && !contractFailed) {
				const passedResult = {
					name: step.name,
					stage: step.stage,
					required: step.required !== false,
					status: "passed",
					execution: "executed",
					outcome: "pass",
					exitCode: 0,
					durationMs: execRes.durationMs,
					timeoutSeconds: step.timeoutSeconds,
					counts: execRes.countsStatus === "unknown" ? null : execRes.counts,
					countsStatus: execRes.countsStatus,
					...(step.requireExecutedTests
						? { requireExecutedTests: true, executedTests: contract.executed }
						: {}),
					outputTruncated: execRes.outputTruncated,
					stdoutTruncated: execRes.stdoutTruncated,
					stderrTruncated: execRes.stderrTruncated,
				};
				results.push(passedResult);
				if (tree) {
					const postTree = computeTreeHash(cwd);
					if (postTree && postTree.hash === tree.hash) {
						// Explicit write-free boundary: never touch receipts or env keys.
						if (!writeFree) {
							if (!loadedEnvKey) {
								console.error(
									"[quality-gate] warning: environment key unavailable; skipping receipt write",
								);
							} else {
								const newReceipt = {
									treeHash: tree.hash,
									checkName: step.name,
									commandHash,
									stage: step.stage,
									passedAt: new Date().toISOString(),
									durationMs: execRes.durationMs,
									countsStatus: execRes.countsStatus,
									...(execRes.countsStatus !== "unknown" && execRes.counts
										? { counts: execRes.counts }
										: {}),
									outputTruncated: execRes.outputTruncated,
									stdoutTruncated: execRes.stdoutTruncated,
									stderrTruncated: execRes.stderrTruncated,
								};
								try {
									if (
										(await recordReceipt(tree.gitDir, newReceipt, { deadline: wrapperDeadline })) &&
										!wrapperHasExpired()
									) {
										receipts.push(newReceipt);
									}
								} catch (err) {
									const msg = err instanceof Error ? err.message : String(err);
									console.error(`[quality-gate] warning: failed to write receipt to ${tree.gitDir}: ${msg}`);
								}
							}
						}
					} else if (postTree) {
						// Advance tree hash so subsequent steps cannot hit stale pre-mutation receipts.
						tree = postTree;
					}
				}
			} else {
				const isRequired = step.required !== false;
				const isWrapperTimeout = execRes.timedOut && execRes.timeoutKind === "wrapper";
				const status = execRes.timedOut ? (isWrapperTimeout ? "wrapper_timeout" : "timeout") : "failed";
				if (isWrapperTimeout) {
					wrapperExpired = true;
					ok = false;
				} else if (isRequired) {
					ok = false;
				}
				if (tree && (keepGoing || !isRequired)) {
					const postTree = computeTreeHash(cwd);
					if (postTree) tree = postTree;
				}
				if (!json) {
					if (execRes.timedOut) {
						if (isWrapperTimeout) {
							console.error(
								`[wrapper_timeout] ${step.name} expired the wrapper deadline (${wrapperTimeoutMs}ms)`,
							);
						} else {
							console.error(`[timeout] ${step.name} exceeded ${step.timeoutSeconds}s`);
						}
					}
					if (step.requireExecutedTests && contractFailed) {
						const countsLabel = execRes.counts ? JSON.stringify(execRes.counts) : "none";
						console.error(
							`[require_executed_tests] ${step.name} failed condition: ${contract.condition} (countsStatus=${execRes.countsStatus} counts=${countsLabel} exit=${execRes.exitCode})`,
						);
					}
					if (!isRequired) {
						console.error(`[warn] optional check ${step.name} failed (exit ${execRes.exitCode})`);
					}
					if (execRes.stdout) {
						console.error(
							`[diagnostics] ${step.name} stdout${execRes.stdoutTruncated ? " (truncated)" : ""}:\n${tailOutput(execRes.stdout)}`,
						);
					}
					if (execRes.stderr) {
						console.error(
							`[diagnostics] ${step.name} stderr${execRes.stderrTruncated ? " (truncated)" : ""}:\n${tailOutput(execRes.stderr)}`,
						);
					}
				}
				const entry = {
					name: step.name,
					stage: step.stage,
					required: isRequired,
					status,
					execution: "executed",
					outcome: status === "failed" ? "fail" : status,
					exitCode: execRes.exitCode,
					durationMs: execRes.durationMs,
					timeoutSeconds: step.timeoutSeconds,
					...(execRes.timedOut ? { timeoutKind: execRes.timeoutKind ?? "suite" } : {}),
					counts: execRes.countsStatus === "unknown" ? null : execRes.counts,
					countsStatus: execRes.countsStatus,
					...(step.requireExecutedTests
						? {
							requireExecutedTests: true,
							executedTests: contract.executed,
							...(contractFailed ? { failedCondition: contract.condition } : {}),
						}
						: {}),
					outputTruncated: execRes.outputTruncated,
					stdoutTruncated: execRes.stdoutTruncated,
					stderrTruncated: execRes.stderrTruncated,
					stdout: tailOutput(execRes.stdout),
					stderr: tailOutput(execRes.stderr),
				};
				results.push(entry);
				if (isWrapperTimeout) {
					pushNotRun(index + 1, "wrapper_expired");
					break;
				}
				if (isRequired && !keepGoing) {
					pushNotRun(index + 1, "previous_failure");
					break;
				}
			}
		}
	} finally {
		if (cancelKillTimer) clearTimeout(cancelKillTimer);
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
	if (cancelledSignal !== null) ok = false;

	if (wrapperHasExpired()) expireWrapper();
	const wrapper = {
		budgetMs: wrapperTimeoutMs,
		elapsedMs: Date.now() - gateStartedAt,
		expired: wrapperExpired,
	};
	const summary = buildGateSummary(results, { ok, stepCount: steps.length, wrapperExpired, groupPlan, groupResults });
	if (!json) {
		console.log(
			`[summary] ok=${summary.ok} complete=${summary.complete} wrapper_expired=${summary.wrapperExpired} steps=${summary.steps.total} required=${summary.steps.required} executed=${summary.steps.executed} cached=${summary.steps.cached} not_run=${summary.steps.notRun} passed=${summary.steps.passed} failed=${summary.steps.failed} timeout=${summary.steps.timeout} wrapper_timeout=${summary.steps.wrapperTimeout} elapsed_ms=${wrapper.elapsedMs}${wrapper.budgetMs !== null ? `/${wrapper.budgetMs}` : ""}`,
		);
		console.log(
			`[counts] executed ${formatCountTotals(summary.counts.executed)} | cached ${formatCountTotals(summary.counts.cached)} | unknown=${summary.counts.unknownSteps.join(",") || "none"} partial=${summary.counts.partialSteps.join(",") || "none"} truncated=${summary.counts.truncatedSteps.join(",") || "none"}`,
		);
		if (options.verificationView === true) {
			for (const line of formatVerificationLines(
				{ ok, treeHash: tree?.hash ?? null, shortHash: tree?.shortHash ?? null, results, summary },
				{
					prefix: "[view] ",
					fullUncachedReason: noCache
						? "--no-cache requested: full uncached execution (not write-free)"
						: null,
				},
			)) {
				console.log(line);
			}
		}
	}

	return {
		ok,
		treeHash: tree?.hash ?? null,
		shortHash: tree?.shortHash ?? null,
		results,
		summary,
		wrapper,
		...(captureLauncher ? { launcherCaptures } : {}),
		...(cancelledSignal !== null
			? {
					cancellation: {
						signal: cancelledSignal,
						exitCode: cancellationExitCode(cancelledSignal),
					},
				}
			: {}),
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
  --verification-view  print the concise read-only fresh/cached verification view
  --keep-going       continue running remaining checks after a failure
  --wrapper-timeout <seconds>  overall gate deadline; reports wrapper expiry separately from per-suite timeouts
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
		verificationView: false,
		keepGoing: false,
		wrapperTimeoutMs: null,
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
			case "--verification-view": args.verificationView = true; break;
			case "--keep-going": args.keepGoing = true; break;
			case "--wrapper-timeout": {
				const raw = next();
				const seconds = Number(raw);
				if (!Number.isFinite(seconds) || seconds <= 0) {
					throw new Error("--wrapper-timeout requires a positive number of seconds");
				}
				args.wrapperTimeoutMs = seconds * 1000;
				break;
			}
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
		verificationView: args.verificationView,
		keepGoing: args.keepGoing,
		json: args.json,
		wrapperTimeoutMs: args.wrapperTimeoutMs,
	});

	if (args.json) {
		console.log(JSON.stringify(summary, null, 2));
	}
	if (summary.cancellation) {
		process.exitCode = summary.cancellation.exitCode;
	} else if (!summary.ok) {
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
