// Shell mutation path evidence extraction for worker activity attribution.

import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import * as path from "node:path";

export interface ShellCommandToken {
	value: string;
	/** True only for unquoted, unescaped shell syntax characters. */
	operator: boolean;
}

export function splitShellCommandTokens(command: string): ShellCommandToken[] {
	const tokens: ShellCommandToken[] = [];
	let current = "";
	let hasToken = false;
	let quote: "'" | '"' | null = null;
	let escaped = false;
	const flush = (): void => {
		if (!hasToken) return;
		tokens.push({ value: current, operator: false });
		current = "";
		hasToken = false;
	};
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (escaped) {
			current += ch;
			hasToken = true;
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (ch === "'") quote = null;
			else current += ch;
			hasToken = true;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') quote = null;
			else if (ch === "\\") escaped = true;
			else current += ch;
			hasToken = true;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			hasToken = true;
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			hasToken = true;
			continue;
		}
		if (";|&<>()".includes(ch)) {
			flush();
			tokens.push({ value: ch, operator: true });
			continue;
		}
		if (ch === "\n" || ch === "\r") {
			flush();
			tokens.push({ value: ";", operator: true });
			continue;
		}
		if (/\s/.test(ch)) {
			flush();
			continue;
		}
		current += ch;
		hasToken = true;
	}
	flush();
	return tokens;
}


export function shellPathCandidate(token: string, cwd: string | undefined): string | undefined {
	if (!token) return undefined;
	if (/^[;&|<>()]+$/.test(token) || token.startsWith("#") || token === "--") return undefined;
	let candidate = token;
	if (candidate.startsWith("-")) {
		const eq = candidate.indexOf("=");
		if (eq <= 0) return undefined;
		candidate = candidate.slice(eq + 1);
	}
	if (!candidate) return undefined;
	if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(candidate)) return undefined;
	if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(candidate)) return undefined;
	if (candidate === "." || candidate === "..") return candidate;
	if (candidate.includes("/") || /\.[A-Za-z0-9]+$/.test(candidate)) return candidate;
	if (cwd) {
		try {
			const st = statSync(path.resolve(cwd, candidate));
			if (st.isFile() || st.isDirectory()) return candidate;
		} catch {
			// Path was created and removed within the command; require a path-like token shape.
		}
	}
	return undefined;
}

const MUTATING_SHELL_COMMANDS = new Set([
	"rm",
	"rmdir",
	"mv",
	"cp",
	"ln",
	"install",
	"mkdir",
	"mkfifo",
	"touch",
	"truncate",
	"chmod",
	"chown",
	"chgrp",
	"tee",
	"dd",
	"patch",
	"unzip",
]);

const MUTATING_GIT_SUBCOMMANDS = new Set([
	"add",
	"rm",
	"mv",
	"restore",
	"checkout",
	"switch",
	"reset",
	"clean",
	"commit",
	"merge",
	"rebase",
	"cherry-pick",
	"revert",
	"am",
	"apply",
	"stash",
	"branch",
	"tag",
	"init",
	"pull",
]);

const GIT_VALUE_FLAGS = new Set([
	"-m",
	"--message",
	"-F",
	"--file",
	"-C",
	"-c",
	"--author",
	"--date",
	"--git-dir",
	"--work-tree",
	"-t",
	"-b",
	"-B",
	"--onto",
	"--strategy",
	"-s",
	"--strategy-option",
	"-X",
]);

function shellSegmentPathArgs(args: string[], cwd: string | undefined): string[] {
	const paths: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (token === "--" || token === "-") continue;
		if (token.startsWith("-")) continue;
		const candidate = shellPathCandidate(token, cwd);
		if (candidate) paths.push(candidate);
	}
	return paths;
}


function processMutatingCommandSegment(
	tokens: string[],
	cwd: string | undefined,
	paths: Set<string>,
): void {
	let start = 0;
	while (start < tokens.length) {
		const token = tokens[start]!;
		if (token === "env" || token === "sudo" || token === "command") {
			start++;
			continue;
		}
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
			start++;
			continue;
		}
		break;
	}
	if (start >= tokens.length) return;
	const command = path.basename(tokens[start]!.toLowerCase());
	const args = tokens.slice(start + 1);

	if (command === "git") {
		let i = 0;
		while (i < args.length && args[i]!.startsWith("-")) {
			const flag = args[i]!;
			i += flag === "-C" || flag === "-c" || flag === "--git-dir" || flag === "--work-tree" ? 2 : 1;
		}
		const subcommand = args[i]?.toLowerCase();
		if (!subcommand) return;
		const rest = args.slice(i + 1);
		for (let j = 0; j < rest.length; j++) {
			const token = rest[j]!;
			if (token.startsWith("--output=")) {
				const candidate = shellPathCandidate(token.slice("--output=".length), cwd);
				if (candidate) paths.add(candidate);
			} else if ((token === "--output" || token === "-o") && rest[j + 1]) {
				const candidate = shellPathCandidate(rest[j + 1]!, cwd);
				if (candidate) paths.add(candidate);
				j++;
			}
		}
		if (!MUTATING_GIT_SUBCOMMANDS.has(subcommand)) return;
		for (let j = 0; j < rest.length; j++) {
			const token = rest[j]!;
			if (token === "--" || token === "-") continue;
			if (token.startsWith("-")) {
				if (GIT_VALUE_FLAGS.has(token) && rest[j + 1] !== undefined) j++;
				continue;
			}
			if (GIT_VALUE_FLAGS.has(rest[j - 1] ?? "")) continue;
			const candidate = shellPathCandidate(token, cwd);
			if (candidate) paths.add(candidate);
		}
		return;
	}

	if (command === "sed" || command === "perl") {
		const inPlace = args.some(
			(flag) => flag === "--in-place" || flag.startsWith("--in-place=") || /^-i/.test(flag),
		);
		if (!inPlace) return;
		let hasExpressionFlag = false;
		let scriptSkipped = false;
		for (let i = 0; i < args.length; i++) {
			const token = args[i]!;
			if (token === "-e" || token === "--expression" || token === "-f" || token === "--file") {
				hasExpressionFlag = true;
				i++;
				continue;
			}
			if (token === "--" || token.startsWith("-")) continue;
			if (!hasExpressionFlag && !scriptSkipped) {
				scriptSkipped = true;
				continue;
			}
			const candidate = shellPathCandidate(token, cwd);
			if (candidate) paths.add(candidate);
		}
		return;
	}

	if (command === "dd") {
		for (const token of args) {
			if (token.startsWith("of=")) {
				const candidate = shellPathCandidate(token.slice(3), cwd);
				if (candidate) paths.add(candidate);
			}
		}
		return;
	}

	if (command === "echo" || command === "printf") return;
	if (!MUTATING_SHELL_COMMANDS.has(command)) return;
	const pathArgs = shellSegmentPathArgs(args, cwd);
	if (command === "cp") {
		const destination = pathArgs.at(-1);
		if (destination) paths.add(destination);
		return;
	}
	for (const candidate of pathArgs) paths.add(candidate);
}

/** Paths explicitly targeted by shell mutation syntax/commands; readers stay unknown. */
export function extractMutatingBashPaths(tokens: ShellCommandToken[], cwd: string | undefined): string[] {
	const paths = new Set<string>();
	let commandTokens: string[] = [];
	const flush = (): void => {
		if (commandTokens.length > 0) processMutatingCommandSegment(commandTokens, cwd, paths);
		commandTokens = [];
	};
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (token.operator && /^[;&|()]+$/.test(token.value)) {
			flush();
			continue;
		}
		if (token.operator && (token.value === ">" || token.value === ">>" || token.value === ">|")) {
			while (i + 1 < tokens.length) {
				const next = tokens[i + 1]!;
				if (next.operator && /^>+$/.test(next.value)) i++;
				else break;
			}
			const target = tokens[i + 1];
			if (target && !target.operator && !/^[;&|()<>]+$/.test(target.value)) {
				const candidate = shellPathCandidate(target.value, cwd);
				if (candidate) paths.add(candidate);
				i++;
			}
			continue;
		}
		if (token.operator && (token.value === "<" || token.value === "<<" || token.value === "<<<")) {
			i++;
			continue;
		}
		commandTokens.push(token.value);
	}
	flush();
	return [...paths];
}


export function extractGitImplicitPathEvidence(tokens: ShellCommandToken[], cwd: string | undefined): string[] {
	if (!cwd) return [];
	let mutatesHead = false;
	let atCommandStart = true;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (token.operator && /^[;|&()]+$/.test(token.value)) {
			atCommandStart = true;
			continue;
		}
		if (token.operator && (token.value === "<" || token.value === ">")) continue;
		if (!atCommandStart) continue;
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token.value)) continue;
		atCommandStart = false;
		if (token.value !== "git" && !token.value.endsWith("/git")) continue;
		let j = i + 1;
		while (j < tokens.length && tokens[j]!.value.startsWith("-")) {
			const opt = tokens[j]!.value;
			j += opt === "-C" || opt === "-c" || opt === "--git-dir" || opt === "--work-tree" ? 2 : 1;
		}
		const subcommand = tokens[j]?.value.toLowerCase();
		if (subcommand && ["cherry-pick", "revert", "merge", "commit", "am"].includes(subcommand)) {
			mutatesHead = true;
		}
	}
	if (!mutatesHead) return [];
	try {
		const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
			cwd,
			encoding: "utf8",
			timeout: 2_000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (!top) return [];
		const output = execFileSync(
			"git",
			["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", "HEAD"],
			{ cwd, encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] },
		);
		return output
			.split("\0")
			.map((entry) => entry.trim())
			.filter((entry) => entry.length > 0)
			.map((entry) => path.join(top, entry));
	} catch {
		return [];
	}
}
