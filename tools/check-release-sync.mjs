#!/usr/bin/env node
// check-release-sync.mjs — verify package.json vs CHANGELOG.md version parity
// and (with --check-installed) inspect local Pi install / tag drift.
//
//   node tools/check-release-sync.mjs
//   node tools/check-release-sync.mjs --check-installed
//
// Zero external dependencies; Node >=22 ESM. Never mutates files.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const PACKAGE_NAME = "advanced-harness-engineering";

const USAGE = `usage: node tools/check-release-sync.mjs [--check-installed] [--help]

Modes:
  (default)          Offline check that package.json version matches the top
                     non-Unreleased heading in CHANGELOG.md. Exits 1 on mismatch.
  --check-installed  Inspect \${PI_AGENT_DIR:-~/.pi/agent}/settings.json and any
                     installed git clone under \${PI_AGENT_DIR:-~/.pi/agent}/git
                     for missing pinned tags or commits behind origin/dev.
                     Prints copy-paste remediation commands without mutating files.
`;

/**
 * Extract the top non-Unreleased level-2 release version from CHANGELOG.md text.
 * Supports both `## [4.1.0] - 2026-12-16` and `## v4.0.0 — 2026-12-16`.
 * @param {string} changelogText
 * @returns {string | null}
 */
export function parseLatestChangelogVersion(changelogText) {
	if (typeof changelogText !== "string") return null;
	for (const rawLine of changelogText.split(/\r?\n/)) {
		if (!rawLine.startsWith("## ") || rawLine.startsWith("### ")) continue;
		const heading = rawLine.slice(3).trim();
		if (/^unreleased$/i.test(heading)) continue;
		const match = /^\[?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\]?(?:\s|$)/.exec(heading);
		if (match) return match[1];
	}
	return null;
}

/**
 * Verify that package.json's version matches the top released version in CHANGELOG.md.
 * @param {string | null | undefined} pkgVersion
 * @param {string} changelogText
 */
export function checkPackageChangelogSync(pkgVersion, changelogText) {
	const normalizedPkg =
		typeof pkgVersion === "string" ? pkgVersion.trim().replace(/^v/, "") : "";
	const changelogVersion = parseLatestChangelogVersion(changelogText);

	if (!normalizedPkg) {
		return {
			ok: false,
			pkgVersion: null,
			changelogVersion,
			reason: "missing-package-version",
			message:
				'package.json is missing a valid "version" field. Set "version" in package.json to match CHANGELOG.md.',
		};
	}

	if (changelogVersion === null) {
		return {
			ok: false,
			pkgVersion: normalizedPkg,
			changelogVersion: null,
			reason: "no-release-heading",
			message: `CHANGELOG.md has no released version heading (found only Unreleased or none) while package.json is at ${normalizedPkg}. Add a "## [${normalizedPkg}] - YYYY-MM-DD" or "## v${normalizedPkg} — YYYY-MM-DD" heading, or align package.json.`,
		};
	}

	if (normalizedPkg !== changelogVersion) {
		return {
			ok: false,
			pkgVersion: normalizedPkg,
			changelogVersion,
			reason: "mismatch",
			message: `Version mismatch: package.json has "${normalizedPkg}" but top CHANGELOG.md release is "${changelogVersion}". Update package.json "version" or add/update the top release heading in CHANGELOG.md.`,
		};
	}

	return {
		ok: true,
		pkgVersion: normalizedPkg,
		changelogVersion,
		reason: "ok",
		message: `OK: package.json (${normalizedPkg}) matches CHANGELOG.md (${changelogVersion}).`,
	};
}

/**
 * Evaluate whether an installed Pi checkout and its settings.json pin are synced.
 * Pure helper for deterministic testing.
 * @param {{
 *   pinRef?: string | null,
 *   remoteTags?: Iterable<string> | null,
 *   installedSha?: string | null,
 *   originDevSha?: string | null,
 *   behindCount?: number | null,
 * }} input
 */
export function evaluateInstalledSyncStatus({
	pinRef = null,
	remoteTags = null,
	remoteRefs = null,
	installedSha = null,
	originDevSha = null,
	behindCount = null,
}) {
	const normalizedPin = typeof pinRef === "string" && pinRef.trim() ? pinRef.trim() : null;
	const rawRefs = remoteRefs ?? remoteTags;
	const tagSet = rawRefs ? new Set(rawRefs) : null;
	const pinExists = normalizedPin && tagSet ? tagSet.has(normalizedPin) : null;
	const normalizedBehind = typeof behindCount === "number" ? behindCount : null;
	const issues = [];

	if (normalizedPin && pinExists === false) {
		issues.push(`Pinned ref "${normalizedPin}" does not exist in remote refs (tags/branches).`);
	}

	if (normalizedBehind !== null && normalizedBehind > 0) {
		issues.push(
			`Installed clone is ${normalizedBehind} commit(s) behind origin/dev (${installedSha ?? "unknown"} vs ${originDevSha ?? "unknown"}).`,
		);
	} else if (
		installedSha &&
		originDevSha &&
		installedSha !== originDevSha
	) {
		issues.push(
			`Installed clone (${installedSha}) differs from origin/dev (${originDevSha})${normalizedBehind === 0 ? " (diverged)" : ""}.`,
		);
	}

	const drifted = issues.length > 0;
	return {
		ok: !drifted,
		drifted,
		pinRef: normalizedPin,
		pinExists,
		behindCount: normalizedBehind,
		installedSha: installedSha ?? null,
		originDevSha: originDevSha ?? null,
		issues,
	};
}

function runGit(cwd, args) {
	const res = spawnSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		timeout: 15_000,
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
	});
	return {
		ok: res.status === 0,
		stdout: (res.stdout ?? "").trim(),
		stderr: (res.stderr ?? "").trim(),
	};
}

function findInstalledClone(gitRoot, maxDepth = 4) {
	if (!existsSync(gitRoot)) return null;
	const queue = [{ dir: gitRoot, depth: 0 }];
	while (queue.length > 0) {
		const { dir, depth } = queue.shift();
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const full = path.join(dir, entry.name);
			if (entry.name === PACKAGE_NAME && existsSync(path.join(full, ".git"))) {
				return full;
			}
			if (depth + 1 < maxDepth && entry.name !== ".git") {
				queue.push({ dir: full, depth: depth + 1 });
			}
		}
	}
	return null;
}

function parsePackagePin(settingsPath) {
	if (!existsSync(settingsPath)) {
		return { found: false, entry: null, pinRef: null };
	}
	try {
		const parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
		const packages = Array.isArray(parsed?.packages) ? parsed.packages : [];
		const entry = packages.find(
			(item) => typeof item === "string" && item.includes(PACKAGE_NAME),
		);
		if (!entry) return { found: true, entry: null, pinRef: null };
		const atIndex = entry.lastIndexOf("@");
		const slashIndex = entry.lastIndexOf("/");
		const pinRef = atIndex > slashIndex ? entry.slice(atIndex + 1).trim() : null;
		return { found: true, entry, pinRef };
	} catch {
		return { found: true, entry: null, pinRef: null, parseError: true };
	}
}

function runRepoMode() {
	const pkgPath = path.join(REPO_ROOT, "package.json");
	const changelogPath = path.join(REPO_ROOT, "CHANGELOG.md");
	const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
	const changelog = readFileSync(changelogPath, "utf8");
	const result = checkPackageChangelogSync(pkg.version, changelog);
	if (result.ok) {
		console.log(result.message);
		return 0;
	}
	console.error(`ERROR: ${result.message}`);
	return 1;
}

function runInstalledMode() {
	const agentDir = process.env.PI_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
	const settingsPath = path.join(agentDir, "settings.json");
	const gitRoot = path.join(agentDir, "git");
	const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
	const expectedTag = pkg?.version ? `v${String(pkg.version).replace(/^v/, "")}` : null;

	const pinInfo = parsePackagePin(settingsPath);
	const cloneDir = findInstalledClone(gitRoot);

	let installedSha = null;
	let originDevSha = null;
	let behindCount = null;
	let originDevUnfetched = false;
	let remoteRefs = [];
	let refSource = "remote";

	if (cloneDir) {
		const headRes = runGit(cloneDir, ["rev-parse", "--short", "HEAD"]);
		if (headRes.ok) installedSha = headRes.stdout;

		const lsRefs = runGit(cloneDir, ["ls-remote", "--heads", "--tags", "origin"]);
		if (lsRefs.ok) {
			const refs = new Set();
			for (const line of lsRefs.stdout.split(/\r?\n/)) {
				const match = /\trefs\/(?:tags|heads)\/([^\^]+)(?:\^\{\})?$/.exec(line.trim());
				if (match) refs.add(match[1]);
			}
			remoteRefs = [...refs];
		} else {
			refSource = "local";
			const refs = new Set();
			const localTags = runGit(cloneDir, ["tag", "-l"]);
			if (localTags.ok) {
				for (const t of localTags.stdout.split(/\r?\n/).filter(Boolean)) refs.add(t);
			}
			const localBranches = runGit(cloneDir, ["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"]);
			if (localBranches.ok) {
				for (const b of localBranches.stdout.split(/\r?\n/).filter(Boolean)) {
					if (b !== "origin/HEAD" && b.startsWith("origin/")) {
						refs.add(b.slice("origin/".length));
					}
				}
			}
			remoteRefs = [...refs];
		}

		const lsDev = runGit(cloneDir, ["ls-remote", "origin", "refs/heads/dev"]);
		if (lsDev.ok && lsDev.stdout) {
			const fullSha = lsDev.stdout.split(/\s+/)[0];
			originDevSha = fullSha.slice(0, 7);
			const revCount = runGit(cloneDir, ["rev-list", "--count", `HEAD..${fullSha}`]);
			if (revCount.ok) {
				behindCount = Number(revCount.stdout);
			} else {
				originDevUnfetched = true;
			}
		} else {
			const localOriginDev = runGit(cloneDir, ["rev-parse", "--short", "origin/dev"]);
			if (localOriginDev.ok) {
				originDevSha = localOriginDev.stdout;
				const revCount = runGit(cloneDir, ["rev-list", "--count", "HEAD..origin/dev"]);
				if (revCount.ok) behindCount = Number(revCount.stdout);
			}
		}
	}

	const status = evaluateInstalledSyncStatus({
		pinRef: pinInfo.pinRef,
		remoteRefs,
		installedSha,
		originDevSha,
		behindCount,
	});

	console.log(`Agent dir:       ${agentDir}`);
	console.log(`Settings pin:    ${pinInfo.entry ?? "(none found)"}`);
	console.log(`Installed clone: ${cloneDir ?? "(not found)"}`);
	console.log(
		`Installed HEAD:  ${status.installedSha ?? "n/a"} | origin/dev: ${status.originDevSha ?? "n/a"} | behind: ${status.behindCount ?? (originDevUnfetched ? "n/a (remote origin/dev not fetched locally)" : "n/a")}`,
	);
	console.log(
		`Pin ref (${status.pinRef ?? "unpinned"}): ${status.pinExists === null ? "n/a" : status.pinExists ? `exists (${refSource})` : `MISSING (${refSource})`}`,
	);
	const expectedTagExists = Boolean(expectedTag && remoteRefs.includes(expectedTag));
	if (expectedTag && remoteRefs.length > 0 && !expectedTagExists) {
		console.log(`Repo version tag ${expectedTag}: MISSING from ${refSource} refs`);
	}

	if (!cloneDir) {
		console.error("DRIFT: No installed git clone found under agent git directory.");
		return 1;
	}

	if (!status.drifted) {
		console.log("OK: Installed Pi checkout and settings pin are in sync.");
		return 0;
	}

	console.error("\nDRIFT DETECTED:");
	for (const issue of status.issues) {
		console.error(`  - ${issue}`);
	}
	console.error("\nRemediation (copy-paste):");
	console.error(`  git -C "${cloneDir}" fetch --tags origin`);
	console.error(
		`  git -C "${cloneDir}" checkout ${expectedTagExists ? expectedTag : "origin/dev"}`,
	);
	if (pinInfo.entry && expectedTag && pinInfo.pinRef !== expectedTag) {
		if (expectedTagExists) {
			const updatedEntry = pinInfo.entry.replace(/@[^@]+$/, `@${expectedTag}`);
			console.error(`  # Update "${settingsPath}" packages entry to: "${updatedEntry}"`);
		} else {
			console.error(
				`  # Note: tag "${expectedTag}" is not on remote yet. Tag & push "${expectedTag}" first, or pin "@dev" in "${settingsPath}".`,
			);
		}
	}
	return 1;
}

const isMain =
	Boolean(process.argv[1]) &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
	const args = process.argv.slice(2);
	if (args.includes("--help") || args.includes("-h")) {
		console.log(USAGE.trimEnd());
		process.exit(0);
	}
	const code = args.includes("--check-installed") ? runInstalledMode() : runRepoMode();
	process.exit(code);
}
