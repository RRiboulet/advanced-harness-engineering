// Filesystem path canonicalization and content fingerprints shared by RPC
// activity tracking and git snapshot reconciliation.

import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import * as path from "node:path";

export function canonicalizePath(targetPath: string): string {
	const resolved = path.resolve(targetPath);
	try {
		return realpathSync(resolved);
	} catch {
		const tail: string[] = [];
		let cur = resolved;
		while (true) {
			const parent = path.dirname(cur);
			if (parent === cur) {
				return resolved;
			}
			tail.unshift(path.basename(cur));
			cur = parent;
			try {
				return path.join(realpathSync(cur), ...tail);
			} catch {
				// continue walking up to an existing ancestor
			}
		}
	}
}

export function resolveCanonicalPath(baseCwd: string | undefined, filePath: string): string {
	return canonicalizePath(baseCwd ? path.resolve(baseCwd, filePath) : filePath);
}

export function toDisplayGitPath(repoRoot: string, gitRelPath: string, cwd: string): string {
	const absPath = canonicalizePath(path.resolve(repoRoot, gitRelPath));
	const canonicalCwd = canonicalizePath(cwd);
	const relToCwd = path.relative(canonicalCwd, absPath);
	return relToCwd && !relToCwd.startsWith("..") && !path.isAbsolute(relToCwd)
		? relToCwd.replace(/\\/g, "/")
		: absPath;
}

export function computeFileSha256Sync(absPath: string): string | null {
	try {
		const buf = readFileSync(absPath);
		return createHash("sha256").update(buf).digest("hex");
	} catch {
		return null;
	}
}

export async function computeFileSha256(absPath: string): Promise<string | null> {
	try {
		const buf = await readFile(absPath);
		return createHash("sha256").update(buf).digest("hex");
	} catch {
		return null;
	}
}
