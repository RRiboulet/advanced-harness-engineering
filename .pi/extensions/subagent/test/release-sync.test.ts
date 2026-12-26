import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import {
	checkPackageChangelogSync,
	evaluateInstalledSyncStatus,
	parseLatestChangelogVersion,
} from "../../../../tools/check-release-sync.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..", "..");
const CHECKER_PATH = path.join(REPO_ROOT, "tools", "check-release-sync.mjs");

test("parseLatestChangelogVersion extracts bracketed and v-prefixed release headings", () => {
	const bracketed = `# Changelog

## Unreleased

## [4.1.0] - 2026-12-16

Added:
- Something

## v4.0.0 — 2026-12-16
`;
	assert.equal(parseLatestChangelogVersion(bracketed), "4.1.0");

	const vPrefixed = `# Changelog

## Unreleased

## v4.0.0 — 2026-12-16

Fixed:
- Something
`;
	assert.equal(parseLatestChangelogVersion(vPrefixed), "4.0.0");
});

test("parseLatestChangelogVersion returns null for Unreleased-only changelog", () => {
	const unreleasedOnly = `# Changelog

## Unreleased

Added:
- Pending work
`;
	assert.equal(parseLatestChangelogVersion(unreleasedOnly), null);
});

test("checkPackageChangelogSync passes on matching version and fails on mismatch or missing release", () => {
	const changelog = `# Changelog

## Unreleased

## [4.1.0] - 2026-12-16

Added:
- Release sync check
`;

	const match = checkPackageChangelogSync("4.1.0", changelog);
	assert.equal(match.ok, true);
	assert.equal(match.pkgVersion, "4.1.0");
	assert.equal(match.changelogVersion, "4.1.0");

	const mismatch = checkPackageChangelogSync("4.2.0", changelog);
	assert.equal(mismatch.ok, false);
	assert.equal(mismatch.reason, "mismatch");
	assert.match(mismatch.message, /4\.2\.0/);
	assert.match(mismatch.message, /4\.1\.0/);

	const unreleasedOnly = `# Changelog

## Unreleased
`;
	const noRelease = checkPackageChangelogSync("4.1.0", unreleasedOnly);
	assert.equal(noRelease.ok, false);
	assert.equal(noRelease.reason, "no-release-heading");
});

test("evaluateInstalledSyncStatus detects synced, lagging clone, and missing pinned tag", () => {
	const synced = evaluateInstalledSyncStatus({
		pinRef: "v4.1.0",
		remoteTags: ["v4.0.0", "v4.1.0"],
		installedSha: "b759f33",
		originDevSha: "b759f33",
		behindCount: 0,
	});
	assert.equal(synced.ok, true);
	assert.equal(synced.drifted, false);
	assert.equal(synced.pinExists, true);
	assert.deepEqual(synced.issues, []);

	const lagging = evaluateInstalledSyncStatus({
		pinRef: "v4.0.0",
		remoteTags: ["v4.0.0"],
		installedSha: "a5179e0",
		originDevSha: "b759f33",
		behindCount: 6,
	});
	assert.equal(lagging.ok, false);
	assert.equal(lagging.drifted, true);
	assert.equal(lagging.pinExists, true);
	assert.equal(lagging.behindCount, 6);
	assert.ok(lagging.issues.some((issue) => /6 commit/.test(issue)));

	const missingTag = evaluateInstalledSyncStatus({
		pinRef: "v4.1.0",
		remoteTags: ["v4.0.0"],
		installedSha: "a5179e0",
		originDevSha: "b759f33",
		behindCount: 6,
	});
	assert.equal(missingTag.ok, false);
	assert.equal(missingTag.drifted, true);
	assert.equal(missingTag.pinExists, false);
	assert.ok(missingTag.issues.some((issue) => /v4\.1\.0/.test(issue)));
});

test("evaluateInstalledSyncStatus flags drift when SHAs differ with behindCount null or 0, and recognizes branch pins", () => {
	// (a) behindCount: null with differing SHAs (e.g., unfetched remote origin/dev)
	const unfetched = evaluateInstalledSyncStatus({
		pinRef: "dev",
		remoteRefs: ["dev", "main", "v4.1.0"],
		installedSha: "a5179e0",
		originDevSha: "b759f33",
		behindCount: null,
	});
	assert.equal(unfetched.ok, false);
	assert.equal(unfetched.drifted, true);
	assert.equal(unfetched.pinExists, true);
	assert.ok(unfetched.issues.some((issue) => /a5179e0.*b759f33/.test(issue)));

	// (b) behindCount: 0 with differing SHAs (e.g., diverged local checkout)
	const diverged = evaluateInstalledSyncStatus({
		pinRef: "dev",
		remoteRefs: ["dev", "main"],
		installedSha: "c123456",
		originDevSha: "b759f33",
		behindCount: 0,
	});
	assert.equal(diverged.ok, false);
	assert.equal(diverged.drifted, true);
	assert.equal(diverged.pinExists, true);
	assert.ok(diverged.issues.some((issue) => /c123456.*b759f33/.test(issue)));

	// (c) branch pins like dev / main recognized as valid remote refs when synced
	for (const branchPin of ["dev", "main"]) {
		const branchSynced = evaluateInstalledSyncStatus({
			pinRef: branchPin,
			remoteRefs: ["dev", "main", "v4.1.0"],
			installedSha: "b759f33",
			originDevSha: "b759f33",
			behindCount: 0,
		});
		assert.equal(branchSynced.ok, true);
		assert.equal(branchSynced.drifted, false);
		assert.equal(branchSynced.pinExists, true);
		assert.deepEqual(branchSynced.issues, []);
	}
});

test("CLI default mode succeeds on current repository", () => {
	const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
	const expectedVersion = String(pkg.version).replace(/^v/, "");
	const result = spawnSync(process.execPath, [CHECKER_PATH], {
		cwd: REPO_ROOT,
		encoding: "utf8",
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.ok(
		result.stdout.includes(expectedVersion),
		`expected stdout to include ${expectedVersion}, got: ${result.stdout}`,
	);
});
