// Read-only shell command classification for worker activity attribution.

import * as path from "node:path";

const SHELL_METACHAR_RE = /&&|\|\||[&;|><`\r\n#]|\$\(/;
const LEADING_ENV_RE =
	/^(?:(?:env(?:\s+-[iu0]+|\s+--ignore-environment)*|[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*))\s+)*/;
const GIT_BRANCH_READ_ONLY_NO_VALUE_FLAGS = new Set([
	"--show-current",
	"--list",
	"--all",
	"--remotes",
	"--verbose",
	"--no-abbrev",
	"--ignore-case",
	"--no-color",
	"--no-column",
	"--quiet",
]);
const GIT_BRANCH_READ_ONLY_VALUE_FLAGS = new Set([
	"--contains",
	"--no-contains",
	"--merged",
	"--no-merged",
	"--points-at",
	"--sort",
	"--format",
	"--abbrev",
	"--color",
	"--column",
]);
const VERIFICATION_MUTATING_FLAGS = new Set([
	"--fix",
	"--unsafe-fixes",
	"--write",
	"--import",
	"--require",
	"-r",
	"-e",
	"--eval",
	"-p",
	"--print",
]);
const VERIFICATION_COMMAND_PATTERNS: readonly RegExp[] = [
	/^node\s+--test\b/i,
	/^(?:python3?(?:\.\d+)?\s+-m\s+)?pytest\b/i,
	/^ruff\b/i,
	/^(?:npx\s+)?vitest\b/i,
	/^(?:npx\s+)?jest\b/i,
	/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|lint|check|typecheck)\b/i,
	/^cargo\s+(?:test|check|clippy)\b/i,
	/^go\s+test\b/i,
	/^make\s+test\b/i,
	/^(?:python3?(?:\.\d+)?\s+-m\s+)?unittest\b/i,
	/^(?:(?:ba|z|da)?sh\s+)?(?:\.\/)?(?:[\w./-]+\/)?run_[^\s]*tests\.sh(?:\s|$)/i,
	/^(?:(?:ba|z|da)?sh\s+)?(?:\.\/)?(?:[\w./-]+\/)?test-isolated-[^\s]*\.sh(?:\s|$)/i,
];
function tokenizeShellWords(input: string): string[] | null {
	const tokens: string[] = [];
	let current = "";
	let hasToken = false;
	let quote: "'" | '"' | null = null;
	let escaped = false;

	for (let i = 0; i < input.length; i++) {
		const ch = input[i]!;
		if (escaped) {
			current += ch;
			hasToken = true;
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (ch === "'") {
				quote = null;
			} else {
				current += ch;
			}
			hasToken = true;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') {
				quote = null;
			} else if (ch === "\\") {
				const next = input[i + 1];
				if (next === '"' || next === "\\") {
					escaped = true;
				} else {
					current += ch;
				}
			} else {
				current += ch;
			}
			hasToken = true;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			hasToken = true;
		} else if (ch === "\\") {
			escaped = true;
			hasToken = true;
		} else if (/\s/.test(ch)) {
			if (hasToken) {
				tokens.push(current);
				current = "";
				hasToken = false;
			}
		} else {
			current += ch;
			hasToken = true;
		}
	}

	if (quote !== null || escaped) return null;
	if (hasToken) tokens.push(current);
	return tokens;
}


function isReadOnlyVerificationCommand(cmdBody: string): boolean {
	if (!VERIFICATION_COMMAND_PATTERNS.some((re) => re.test(cmdBody))) return false;
	const tokens = tokenizeShellWords(cmdBody);
	if (!tokens || tokens.length === 0) return false;
	if (tokens[0]?.toLowerCase() === "ruff" && tokens[1]?.toLowerCase() === "format") return false;
	for (const tok of tokens) {
		const eqIdx = tok.indexOf("=");
		const flag = eqIdx > 0 ? tok.slice(0, eqIdx) : tok;
		if (VERIFICATION_MUTATING_FLAGS.has(flag)) return false;
	}
	return true;
}

function isReadOnlyGitInspectionCommand(command: string): boolean {
	const tokens = tokenizeShellWords(command);
	if (!tokens || tokens.length < 2) return false;
	if (tokens[0]!.toLowerCase() !== "git") return false;
	const subcmd = tokens[1]!.toLowerCase();
	if (!["status", "rev-parse", "diff", "log", "show", "branch", "merge-base"].includes(subcmd)) {
		return false;
	}
	const restTokens = tokens.slice(2);
	if (restTokens.length === 0) return true;
	if (subcmd === "diff" || subcmd === "log" || subcmd === "show") {
		for (const tok of restTokens) {
			if (tok === "--") break;
			if (
				tok === "--output" ||
				tok.startsWith("--output=") ||
				tok === "-o" ||
				tok.startsWith("-o") ||
				tok === "--ext-diff" ||
				tok.startsWith("--ext-diff=")
			) {
				return false;
			}
		}
		return true;
	}
	if (subcmd === "branch") {
		let expectingFlagValue = false;
		for (const tok of restTokens) {
			if (expectingFlagValue) {
				if (tok === "--" || tok.startsWith("-")) return false;
				expectingFlagValue = false;
				continue;
			}
			if (tok === "--") return false;
			if (!tok.startsWith("-")) return false;
			if (GIT_BRANCH_READ_ONLY_NO_VALUE_FLAGS.has(tok)) continue;
			if (/^-[larviq]+$/.test(tok)) continue;
			if (GIT_BRANCH_READ_ONLY_VALUE_FLAGS.has(tok)) {
				expectingFlagValue = true;
				continue;
			}
			const eqIdx = tok.indexOf("=");
			if (eqIdx > 0 && GIT_BRANCH_READ_ONLY_VALUE_FLAGS.has(tok.slice(0, eqIdx))) {
				continue;
			}
			return false;
		}
		return true;
	}
	return true;
}


const READ_ONLY_FILE_COMMANDS = new Set([
	"cat",
	"head",
	"tail",
	"less",
	"more",
	"ls",
	"pwd",
	"stat",
	"file",
	"wc",
	"grep",
	"egrep",
	"fgrep",
	"rg",
	"ag",
	"diff",
	"cmp",
	"basename",
	"dirname",
	"realpath",
	"readlink",
	"which",
	"type",
	"echo",
	"printf",
	"date",
	"uname",
	"whoami",
	"id",
]);

function isReadOnlyFileInspectionCommand(cmdBody: string): boolean {
	const tokens = tokenizeShellWords(cmdBody);
	if (!tokens || tokens.length === 0) return false;
	const command = path.basename(tokens[0]!.toLowerCase());
	if (READ_ONLY_FILE_COMMANDS.has(command)) return true;
	if (command === "find") {
		return !tokens.some((token) =>
			/^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)(?:$|=)/.test(token),
		);
	}
	return false;
}


export function isNonMutatingBashCommand(command: string): boolean {
	const trimmed = command.trim();
	if (!trimmed) return false;
	if (SHELL_METACHAR_RE.test(trimmed)) return false;
	const envPrefixMatch = trimmed.match(LEADING_ENV_RE);
	const envPrefix = envPrefixMatch ? envPrefixMatch[0] : "";
	if (/\bGIT_[A-Z0-9_]*\s*=/i.test(envPrefix)) {
		return false;
	}
	const cmdBody = trimmed.slice(envPrefix.length);
	if (!cmdBody) return false;
	return (
		isReadOnlyVerificationCommand(cmdBody) ||
		isReadOnlyGitInspectionCommand(cmdBody) ||
		isReadOnlyFileInspectionCommand(cmdBody)
	);
}

