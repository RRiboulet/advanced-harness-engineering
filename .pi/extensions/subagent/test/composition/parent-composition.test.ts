// Guards the SUB-14 correction boundary: bootstrap/parent.ts is composition and
// registration wiring, not a broad replacement factory or runtime owner.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const PARENT_URL = new URL("../../bootstrap/parent.ts", import.meta.url);

test("bootstrap/parent.ts stays a small composition and registration module", async () => {
	const source = await readFile(PARENT_URL, "utf8");
	const lineCount = source.trimEnd().split(/\r?\n/).length;
	assert.ok(lineCount < 500, `bootstrap/parent.ts must stay under 500 lines (found ${lineCount})`);
	assert.match(source, /const SUBAGENT_DESCRIPTION =/);
	assert.match(source, /export function registerParentExtension\(/);
	const definedFunctions = [...source.matchAll(/\b(?:async\s+)?function\s+([A-Za-z0-9_$]+)/g)].map(
		(match) => match[1],
	);
	assert.deepEqual(definedFunctions.sort(), ["registerParentExtension"]);
	assert.doesNotMatch(source, /\bclass\s+[A-Za-z0-9_$]+/);
	assert.doesNotMatch(source, /\bnew\s+(?:Map|Set)\b/);
	assert.doesNotMatch(source, /\blet\s+[A-Za-z_$]/, "parent wiring holds no mutable closure state");
});
