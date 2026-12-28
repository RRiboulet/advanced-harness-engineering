// Guards the SUB-15 test layout: the default Suite command expands
// `.pi/extensions/subagent/test/*.test.ts` (top level only), so every moved
// domain-boundary test must keep a discoverable root entry that imports it.
//
// The root entry is deliberately a one-line in-process import (not a child
// process wrapper), preserving process count and the exact moved assertions.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

const TEST_DIR = import.meta.dirname;
const DOMAIN_DIRS = [
	"adapters",
	"authorization",
	"composition",
	"domain",
	"persistence",
	"presentation",
	"rpc",
	"runtime",
	"support",
];

async function nestedTestFiles(): Promise<string[]> {
	const found: string[] = [];
	for (const dir of DOMAIN_DIRS) {
		let entries;
		try {
			entries = await readdir(path.join(TEST_DIR, dir), { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry.isFile() && entry.name.endsWith(".test.ts")) {
				found.push(path.posix.join(dir, entry.name));
			}
		}
	}
	return found.sort();
}

async function importedPath(file: string): Promise<string | undefined> {
	const source = await readFile(file, "utf8");
	const match = /^await import\("(\.\/[^"]+)"\);\s*$/m.exec(source);
	return match?.[1];
}

test("every moved domain test has a top-level discoverable Suite entry", async () => {
	const nested = await nestedTestFiles();
	assert.ok(nested.length > 0, "moved domain tests must still exist under test/");
	for (const relPath of nested) {
		const basename = path.posix.basename(relPath);
		const shim = path.join(TEST_DIR, basename);
		const imported = await importedPath(shim);
		assert.equal(
			imported,
			`./${relPath}`,
			`${basename} must be a root Suite entry importing ./${relPath}`,
		);
		const source = await readFile(shim, "utf8");
		assert.match(source, /^enableCompileCache\(\);$/m, `${basename} enables the compile cache before importing`);
	}
});

test("moved harness helper import paths remain usable through compatibility entries", async () => {
	for (const [compat, target] of [
		["lifecycle-harness.ts", "support/lifecycle-harness.ts"],
		["rpc-harness.ts", "support/rpc-harness.ts"],
	] as const) {
		const source = await readFile(path.join(TEST_DIR, compat), "utf8");
		assert.match(
			source,
			new RegExp(`^export \\* from "\\./${target.replace(".", "\\.")}";$`, "m"),
			`${compat} must re-export ${target}`,
		);
	}
	const smoke = await importedPath(path.join(TEST_DIR, "worker-startup-smoke.ts"));
	assert.equal(smoke, "./runtime/worker-startup-smoke.ts");
	assert.equal(
		existsSync(path.join(TEST_DIR, "worker-startup-fixture.ts")),
		false,
		"unused root worker-startup-fixture compatibility entry must stay removed",
	);
});
