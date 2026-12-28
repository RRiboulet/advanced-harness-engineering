// Guards the SUB-14 composition boundary: index.ts stays a small registration
// selector and compatibility export surface, not a runtime implementation file.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const INDEX_URL = new URL("../../index.ts", import.meta.url);

test("index.ts stays a sub-100-line composition entry point", async () => {
	const source = await readFile(INDEX_URL, "utf8");
	const lineCount = source.trimEnd().split(/\r?\n/).length;
	assert.ok(lineCount < 100, `index.ts must stay under 100 lines (found ${lineCount})`);
	assert.match(source, /export default function subagentExtension\(/);
	assert.match(source, /export function createSubagentExtension\(/);
	assert.match(source, /registerChildExtension\(/);
	assert.match(source, /registerParentExtension\(/);
	// Only the two compatible factory functions may be defined here; runtime
	// services, state and adapters belong to their owners.
	const definedFunctions = [...source.matchAll(/\b(?:async\s+)?function\s+([A-Za-z0-9_$]+)/g)].map(
		(match) => match[1],
	);
	assert.deepEqual(definedFunctions.sort(), ["createSubagentExtension", "subagentExtension"]);
	assert.doesNotMatch(source, /\b(?:class|let)\s+[A-Za-z0-9_$]+/);
	assert.doesNotMatch(source, /\bnew\s+(?:Map|Set)\b/);
	assert.doesNotMatch(source, /\b(?:writeFile|readFile|spawn|spawnSync|mkdir)\b/);
});
