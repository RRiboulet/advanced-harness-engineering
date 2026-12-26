import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";

import { redactSecrets, sanitizeStructuredValue } from "../../orchestrator/advisor.ts";
import { CONTEXT_DELTA_MESSAGE_TYPE } from "../../orchestrator/context-delta.ts";
import orchestratorExtension from "../../orchestrator/index.ts";
import {
	createLoopState,
	invocationLabel,
	loopSignature,
	recordCall,
	recordResult,
} from "../../orchestrator/loop.ts";
import { createFakeHost } from "./fake-pi.ts";
import { withEnv } from "./helpers.ts";

const FIXED_NOW = 1_800_000_000_000;
const LARGE_INPUT_CHARS = 32 * 1024;
const LARGE_INPUT_BUDGET_MS = 750;

test("review 1: credential keys, authorization schemes, and unquoted punctuation cannot leak", () => {
	const cases = [
		{
			text: "Authorization: token SYNTHETIC_AUTH",
			expected: "Authorization: token [redacted]",
		},
		{
			text: 'Authorization: "token SYNTHETIC_AUTH_QUOTED"',
			expected: 'Authorization: "token [redacted]"',
		},
		{ text: "SECRET_KEY=SYNTHETIC_KEY", expected: "SECRET_KEY=[redacted]" },
		{ text: 'SECRET_KEY="SYNTHETIC_KEY_QUOTED"', expected: 'SECRET_KEY="[redacted]"' },
		{ text: "password=my,SYNTHETIC_SUFFIX", expected: "password=[redacted]" },
		{ text: "password=my;SYNTHETIC_SUFFIX", expected: "password=[redacted]" },
		{ text: 'password="my,SYNTHETIC_SUFFIX"', expected: 'password="[redacted]"' },
		{
			text: '{"password":"my,SYNTHETIC_SUFFIX","safe":"keep"}',
			expected: '{"password":"[redacted]","safe":"keep"}',
		},
		{
			text: '{"password":my,"safe":"keep"}',
			expected: '{"password":[redacted],"safe":"keep"}',
		},
	] as const;

	for (const { text, expected } of cases) {
		const redacted = redactSecrets(text);
		assert.equal(redacted, expected, text);
		assert.equal(redactSecrets(redacted), redacted, `redaction must be idempotent: ${text}`);
		assert.doesNotMatch(redacted, /SYNTHETIC_/u, text);
	}
});

test("review 1: ambiguous credential boundaries fail closed across quoting and escaping permutations", () => {
	const cases = [
		{
			text: "Authorization: SYNTHETIC_BARE # expired",
			expected: "Authorization: [redacted]",
		},
		{
			text: "Authorization: Digest SYNTHETIC_DIGEST # expired",
			expected: "Authorization: [redacted]",
		},
		{
			text: "Authorization: Bearer SYNTHETIC_BEARER # expired",
			expected: "Authorization: Bearer [redacted]",
		},
		{
			text: "Authorization: Basic SYNTHETIC_BASIC # expired",
			expected: "Authorization: Basic [redacted]",
		},
		{ text: 'password="my",SYNTHETIC_COMMA', expected: 'password="[redacted]"' },
		{ text: "password='my',SYNTHETIC_COMMA", expected: "password='[redacted]'" },
		{ text: 'password="my"SYNTHETIC_TAIL', expected: 'password="[redacted]"' },
		{ text: "export SECRET_KEY='a'SYNTHETIC_TAIL", expected: "export SECRET_KEY='[redacted]'" },
		{ text: 'export SECRET_KEY="a"SYNTHETIC_TAIL', expected: 'export SECRET_KEY="[redacted]"' },
		{
			text: String.raw`{"password":"my\"SYNTHETIC_JSON","safe":"keep"}`,
			expected: String.raw`{"password":"[redacted]","safe":"keep"}`,
		},
		{
			text: String.raw`{"safe":"keep","password":"my\"SYNTHETIC_JSON"}`,
			expected: String.raw`{"safe":"keep","password":"[redacted]"}`,
		},
		{
			text: String.raw`curl --data "{\"password\":\"SYNTHETIC_JSON\",\"safe\":\"keep\"}"`,
			expected: String.raw`curl --data "{\"password\":\"[redacted]\",\"safe\":\"keep\"}"`,
		},
		{
			text: String.raw`curl --data "{\"safe\":\"keep\",\"password\":\"my\\\"SYNTHETIC_JSON\"}"`,
			expected: String.raw`curl --data "{\"safe\":\"keep\",\"password\":\"[redacted]\"}"`,
		},
	] as const;

	for (const { text, expected } of cases) {
		const redacted = redactSecrets(text);
		assert.equal(redacted, expected, text);
		assert.equal(redactSecrets(redacted), redacted, `redaction must be idempotent: ${text}`);
		assert.doesNotMatch(redacted, /SYNTHETIC_/u, text);
	}
});

test("review 2: continued assignments and shell-escaped Unicode credential keys fail closed", () => {
	const cases = [
		"export SECRET_KEY='a'\\\nSYNTHETIC_CONTINUED",
		String.raw`curl --data "{\"pass\\u0077ord\":\"SYNTHETIC_UNICODE\",\"safe\":\"keep\"}"`,
	];

	for (const text of cases) {
		const redacted = redactSecrets(text);
		assert.doesNotMatch(redacted, /SYNTHETIC_/u, text);
		assert.match(redacted, /\[redacted\]/u, text);
		assert.equal(redactSecrets(redacted), redacted, `redaction must be idempotent: ${text}`);
	}
});

test("review 3: nested JSON encoding and credential-key continuations fail closed", () => {
	const original = String.raw`curl --data "{\"pass\\u0077ord\":\"SYNTHETIC_UNICODE\",\"safe\":\"keep\"}"`;
	const cases = [
		JSON.stringify({ command: original }),
		JSON.stringify({ nested: JSON.stringify({ command: original }) }),
		"export SEC\\\nRET_KEY=SYNTHETIC_KEY",
		"export SEC\\\r\nRET_KEY=SYNTHETIC_KEY",
		"export SEC\\\nRET\\\n_KEY=SYNTHETIC_KEY",
	];

	for (const text of cases) {
		const redacted = redactSecrets(text);
		assert.doesNotMatch(redacted, /SYNTHETIC_/u, text);
		assert.match(redacted, /\[redacted\]/u, text);
		assert.equal(redactSecrets(redacted), redacted, `redaction must be idempotent: ${text}`);
	}
});

test("review 6: unmatched quotes do not hide independently encoded credentials", () => {
	const ordinary = String.raw`can't parse: {"detail":"pass\u0077ord=TEST_SECRET"}`;
	assert.equal(redactSecrets(ordinary), String.raw`can't parse: {"detail":"[redacted]"}`);

	const multiple = String.raw`can't parse: {"first":"pass\u0077ord=TEST_SECRET","second":"access\u005ftoken=TEST_SECRET"}`;
	assert.equal(
		redactSecrets(multiple),
		String.raw`can't parse: {"first":"[redacted]","second":"[redacted]"}`,
	);

	const ambiguous = [
		String.raw`"unterminated {"detail":"pass\u0077ord=TEST_SECRET"}`,
		String.raw`\"unterminated {"detail":"pass\u0077ord=TEST_SECRET"}`,
	];
	for (const text of [ordinary, multiple, ...ambiguous]) {
		const redacted = redactSecrets(text);
		assert.doesNotMatch(redacted, /TEST_SECRET/u, text);
		assert.match(redacted, /\[redacted\]/u, text);
		assert.equal(redactSecrets(redacted), redacted, `redaction must be idempotent: ${text}`);
	}
});

test("review 7: shell-escaped Unicode values cannot hide encoded sensitive assignments", () => {
	const clear = String.raw`curl --data \"{\"detail\":\"pass\u0077ord=TEST_SECRET\",\"safe\":\"keep\"}\"`;
	assert.equal(
		redactSecrets(clear),
		String.raw`curl --data \"{\"detail\":\"[redacted]\",\"safe\":\"keep\"}\"`,
	);

	const multiple = String.raw`{\"detail\":\"pass\\u0077ord=TEST_SECRET;access\u005ftoken=TEST_SECRET\",\"safe\":\"keep\"}`;
	assert.equal(
		redactSecrets(multiple),
		String.raw`{\"detail\":\"[redacted]\",\"safe\":\"keep\"}`,
	);

	const clean = String.raw`{\"detail\":\"foo\u0041=bar\",\"safe\":\"keep\"}`;
	assert.equal(redactSecrets(clean), clean);
	for (const text of [clear, multiple, clean]) {
		const redacted = redactSecrets(text);
		assert.equal(redactSecrets(redacted), redacted, `redaction must be idempotent: ${text}`);
	}

	const ambiguous = [
		String.raw`{\"detail\":\"pass\u0077ord=TEST_SECRET}`,
		String.raw`{\"detail\":\"pass\u0077ord=TEST_SECRET\",\"safe\":\"keep\"}`,
		String.raw`pass\u0077ord=\"TEST_SECRET`,
		String.raw`{\"detail\":\"pass\u00ZZord=TEST_SECRET\"}`,
	];
	for (const text of ambiguous) {
		const redacted = redactSecrets(text);
		assert.doesNotMatch(redacted, /TEST_SECRET/u, text);
		assert.match(redacted, /\[redacted\]/u, text);
		assert.equal(redactSecrets(redacted), redacted, `redaction must be idempotent: ${text}`);
	}
});

test("review 8: decoded spans cannot hide credentials behind whitespace or redaction markers", () => {
	const cases = [
		String.raw`{\"detail\":\"error\u0020pass\u0077ord=TEST_SECRET\",\"safe\":\"keep\"`,
		String.raw`pass\u0077ord=\"[redacted]\",TEST_SECRET`,
		String.raw`pass\u0077ord=[redacted],TEST_SECRET`,
		String.raw`pass\qord=TEST_SECRET`,
	];
	for (const text of cases) {
		const redacted = redactSecrets(text);
		assert.doesNotMatch(redacted, /TEST_SECRET/u, text);
		assert.match(redacted, /\[redacted\]/u, text);
		assert.equal(redactSecrets(redacted), redacted, `redaction must be idempotent: ${text}`);

		const label = invocationLabel("bash", { command: text });
		assert.doesNotMatch(label, /TEST_SECRET/u, `invocation label leaked: ${text}`);

		const input = { command: "npm test" };
		const call = { tool: "bash", signature: loopSignature("bash", input), invocation: "npm test" };
		const state = createLoopState();
		recordCall(state, call);
		recordResult(state, call, { isError: true, text });
		assert.doesNotMatch(JSON.stringify(state), /TEST_SECRET/u, `loop error leaked: ${text}`);
	}

	const clean = String.raw`error\u0020foo\u0041=bar`;
	assert.equal(redactSecrets(clean), clean);
});

test("review 9: ambiguous decoded spans fail closed on any sensitive key", () => {
	const cases = [
		{ text: String.raw`{\"pass\u0077ord\"\n:\"TEST_SECRET\"}`, secret: "TEST_SECRET" },
		{ text: String.raw`pass\u0077ord\":\"[redacted],TEST_SECRET\"`, secret: "TEST_SECRET" },
		{ text: String.raw`{\"pass\u0077ord\"\n:\"NEUTRAL_VALUE\"}`, secret: "NEUTRAL_VALUE" },
		{ text: String.raw`pass\u0077ord\":\"[redacted],NEUTRAL_VALUE\"`, secret: "NEUTRAL_VALUE" },
	];
	for (const { text, secret } of cases) {
		const redacted = redactSecrets(text);
		assert.ok(!redacted.includes(secret), text);
		assert.match(redacted, /\[redacted\]/u, text);
		assert.equal(redactSecrets(redacted), redacted, `redaction must be idempotent: ${text}`);

		const label = invocationLabel("bash", { command: text });
		assert.ok(!label.includes(secret), `invocation label leaked: ${text}`);

		const input = { command: "npm test" };
		const call = { tool: "bash", signature: loopSignature("bash", input), invocation: "npm test" };
		const state = createLoopState();
		recordCall(state, call);
		recordResult(state, call, { isError: true, text });
		assert.ok(!JSON.stringify(state).includes(secret), `loop error leaked: ${text}`);
	}

	const clean = [
		String.raw`{\"detail\"\n:\"keep\",\"safe\":\"also\"}`,
		String.raw`foo\u0041\":\"bar\"`,
		String.raw`{\"detail\":\"keep\",\"safe\":\"foo\u0041=bar\"}`,
		String.raw`{\"detail\":\"password\",\"safe\":\"keep\"}`,
	];
	for (const text of clean) {
		assert.equal(redactSecrets(text), text);
		assert.equal(redactSecrets(redactSecrets(text)), text);
	}
});

test("review 10: decoded nested assignments allow JSON whitespace before the separator", () => {
	const cases = [
		String.raw`{"detail":"\"pass\u0077ord\" :\"NEUTRAL_VALUE\"","safe":"keep"}`,
		String.raw`{"detail":"\"pass\u0077ord\"\t:\"NEUTRAL_VALUE\"","safe":"keep"}`,
		String.raw`{"detail":"\"pass\u0077ord\"\n:\"NEUTRAL_VALUE\"","safe":"keep"}`,
		String.raw`{"detail":"\"pass\u0077ord\"\r:\"NEUTRAL_VALUE\"","safe":"keep"}`,
		String.raw`{"detail":"\"pass\u0077ord\"\r\n:\"NEUTRAL_VALUE\"","safe":"keep"}`,
	];
	for (const text of cases) {
		const redacted = redactSecrets(text);
		const label = invocationLabel("bash", { command: text });
		const persisted = JSON.stringify(sanitizeStructuredValue({ command: text }));
		const input = { command: "npm test" };
		const call = { tool: "bash", signature: loopSignature("bash", input), invocation: "npm test" };
		const state = createLoopState();
		recordCall(state, call);
		recordResult(state, call, { isError: true, text });

		for (const output of [redacted, label, persisted, JSON.stringify(state)]) {
			assert.ok(!output.includes("NEUTRAL_VALUE"), `nested assignment leaked: ${text}\n${output}`);
			assert.match(output, /\[redacted\]/u, text);
			assert.match(output, /keep/u, `clean sibling was lost: ${text}\n${output}`);
		}
		assert.equal(redactSecrets(redacted), redacted, `redaction must be idempotent: ${text}`);
	}
});

test("review 10: malformed encoded arrays have bounded scaling without hiding later credentials", () => {
	const fragment = String.raw` [\u0041`;
	const input = fragment.repeat(64 * 1024 / fragment.length) +
		String.raw` {"password":"LATER_SECRET","safe":"keep"}`;
	const started = performance.now();
	const redacted = redactSecrets(input);
	const elapsed = performance.now() - started;
	assert.ok(!redacted.includes("LATER_SECRET"), "a valid credential after malformed prefixes leaked");
	assert.match(redacted, /\[redacted\]/u);
	assert.match(redacted, /"safe":"keep"/u, "the clean sibling after malformed prefixes was lost");
	assert.ok(elapsed < 1_500, `64 KiB of malformed encoded arrays took ${elapsed.toFixed(1)}ms`);
});

test("review 11: mixed malformed and empty arrays do not rescan overlapping suffixes", () => {
	const fragment = String.raw` [\u0041,[]`;
	const input = fragment.repeat(64 * 1024 / fragment.length) +
		String.raw` {"password":"LATER_SECRET","safe":"keep"}`;
	const started = performance.now();
	const redacted = redactSecrets(input);
	const elapsed = performance.now() - started;
	assert.ok(!redacted.includes("LATER_SECRET"), "a valid credential after mixed containers leaked");
	assert.match(redacted, /\[redacted\]/u);
	assert.match(redacted, /"safe":"keep"/u, "clean sibling after mixed containers was lost");
	assert.ok(elapsed < LARGE_INPUT_BUDGET_MS, `64 KiB of mixed malformed/empty arrays took ${elapsed.toFixed(1)}ms`);
});

test("review 8: clean Unicode escapes without an assignment scan in linear time", () => {
	const input = String.raw`{\"detail\":\"` +
		String.raw`\u0041`.repeat(LARGE_INPUT_CHARS / 6) +
		String.raw`\"}`;
	const started = performance.now();
	const redacted = redactSecrets(input);
	const elapsed = performance.now() - started;
	assert.equal(redacted, input);
	assert.equal(redactSecrets(redacted), redacted);
	assert.ok(elapsed < LARGE_INPUT_BUDGET_MS, `32 KiB of clean Unicode escapes took ${elapsed.toFixed(1)}ms`);
});

test("review 3: invocation labels sanitize structured values before truncation", () => {
	const original = String.raw`curl --data "{\"pass\\u0077ord\":\"SYNTHETIC_UNICODE\",\"safe\":\"keep\"}"`;
	const command = original.replace("keep", `keep${"x".repeat(180)}`);
	const label = invocationLabel("bash", { command });
	assert.ok(label.length <= 161, `label length was ${label.length}`);
	assert.doesNotMatch(label, /SYNTHETIC_UNICODE/u);
	assert.match(label, /\[redacted\]/u);
});

test("review 3: structured sensitive keys are removed before JSON serialization", () => {
	const continuedKey = "SEC\\\nRET_KEY";
	const encodedKey = String.raw`pass\u0077ord`;
	const sanitized = sanitizeStructuredValue({
		[continuedKey]: "SYNTHETIC_CONTINUED",
		[encodedKey]: "SYNTHETIC_ENCODED",
		safe: "keep",
	});
	const serialized = JSON.stringify(sanitized);
	assert.doesNotMatch(serialized, /SYNTHETIC_/u);
	assert.match(serialized, /\[redacted\]/u);
	assert.match(serialized, /keep/u);
	assert.equal(JSON.stringify(sanitizeStructuredValue(JSON.parse(serialized))), serialized);
});

test("review 3: loop error evidence is redacted before first-line truncation", () => {
	const original = String.raw`curl --data "{\"pass\\u0077ord\":\"SYNTHETIC_UNICODE\",\"safe\":\"keep\"}"`;
	const error = original.replace("keep", `keep${"x".repeat(180)}`);
	const input = { command: "npm test" };
	const call = { tool: "bash", signature: loopSignature("bash", input), invocation: "npm test" };
	const state = createLoopState();
	recordCall(state, call);
	recordResult(state, call, { isError: true, text: error });
	const persisted = JSON.stringify(state);
	assert.doesNotMatch(persisted, /SYNTHETIC_UNICODE/u);
	assert.match(persisted, /\[redacted\]/u);
});

test("review 4: invocation labels scan large clean tool inputs without quadratic backtracking", () => {
	const input = { path: "fixture", content: "A".repeat(LARGE_INPUT_CHARS) };
	const started = performance.now();
	const label = invocationLabel("write", input);
	const elapsed = performance.now() - started;
	assert.equal(label, "fixture");
	assert.ok(elapsed < LARGE_INPUT_BUDGET_MS, `32 KiB clean input took ${elapsed.toFixed(1)}ms`);
});

test("review 4: structured image sanitation scans large clean content without quadratic backtracking", () => {
	const data = "A".repeat(LARGE_INPUT_CHARS);
	const started = performance.now();
	const sanitized = sanitizeStructuredValue({ type: "image", data }) as { type: string; data: string };
	const elapsed = performance.now() - started;
	assert.deepEqual(sanitized, { type: "image", data });
	assert.ok(elapsed < LARGE_INPUT_BUDGET_MS, `32 KiB clean image content took ${elapsed.toFixed(1)}ms`);
});

test("review 4: assignment candidate scanning is linear across long escape runs", () => {
	const input = "\\".repeat(LARGE_INPUT_CHARS);
	const started = performance.now();
	const redacted = redactSecrets(input);
	const elapsed = performance.now() - started;
	assert.equal(redacted, input);
	assert.ok(elapsed < LARGE_INPUT_BUDGET_MS, `32 KiB clean escape run took ${elapsed.toFixed(1)}ms`);
});

test("review 5: structured image sanitation scans repeated base64 scheme characters in linear time", () => {
	const data = "A+".repeat(LARGE_INPUT_CHARS / 2);
	const started = performance.now();
	const sanitized = sanitizeStructuredValue({ type: "image", data }) as { type: string; data: string };
	const elapsed = performance.now() - started;
	assert.deepEqual(sanitized, { type: "image", data });
	assert.ok(elapsed < LARGE_INPUT_BUDGET_MS, `32 KiB repeated A+ base64 took ${elapsed.toFixed(1)}ms`);
});

test("review 5: loop error redaction scans an unterminated escaped quote in linear time", () => {
	const error = `first line\n${"\\".repeat(LARGE_INPUT_CHARS)}"`;
	const input = { command: "npm test" };
	const call = { tool: "bash", signature: loopSignature("bash", input), invocation: "npm test" };
	const state = createLoopState();
	recordCall(state, call);
	const started = performance.now();
	recordResult(state, call, { isError: true, text: error });
	const elapsed = performance.now() - started;
	assert.equal(state.records[0]?.error, "first line");
	assert.ok(elapsed < LARGE_INPUT_BUDGET_MS, `32 KiB unterminated escaped quote took ${elapsed.toFixed(1)}ms`);
});

test("review 6: repeated unmatched quotes stay linear without hiding later credentials", () => {
	const prefix = "'".repeat(LARGE_INPUT_CHARS);
	const input = prefix + String.raw` {"detail":"pass\u0077ord=TEST_SECRET"}`;
	const started = performance.now();
	const redacted = redactSecrets(input);
	const elapsed = performance.now() - started;
	assert.equal(redacted, prefix + String.raw` {"detail":"[redacted]"}`);
	assert.ok(elapsed < LARGE_INPUT_BUDGET_MS, `32 KiB unmatched quotes took ${elapsed.toFixed(1)}ms`);
});

test("review 7: clean shell-escaped Unicode assignments retain linear scanning", () => {
	const input = String.raw`{\"detail\":\"` +
		String.raw`foo\u0041=bar;`.repeat(LARGE_INPUT_CHARS / 16) +
		String.raw`\",\"safe\":\"keep\"}`;
	const started = performance.now();
	const redacted = redactSecrets(input);
	const elapsed = performance.now() - started;
	assert.equal(redacted, input);
	assert.ok(elapsed < LARGE_INPUT_BUDGET_MS, `clean encoded assignments took ${elapsed.toFixed(1)}ms`);
});

test("review 1: the compaction producer redacts reviewer triggers in delivery and audit", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce13-redaction-review-"));
	try {
		const todosDir = path.join(cwd, "todos");
		await mkdir(todosDir, { recursive: true });
		const titles = [
			"Authorization: token SYNTHETIC_AUTH",
			'Authorization: "token SYNTHETIC_AUTH_QUOTED"',
			"SECRET_KEY=SYNTHETIC_KEY",
			"password=my,SYNTHETIC_SUFFIX",
			'password="my,SYNTHETIC_QUOTED_SUFFIX"',
			"Authorization: SYNTHETIC_BARE # expired",
			"Authorization: Digest SYNTHETIC_DIGEST # expired",
			'password="my",SYNTHETIC_COMMA',
			"password='my',SYNTHETIC_COMMA",
			"export SECRET_KEY='a'SYNTHETIC_TAIL",
			'middleware SET token="abc"SYNTHETIC_TAIL',
			String.raw`curl --data "{\"password\":\"SYNTHETIC_JSON\",\"safe\":\"keep\"}"`,
			String.raw`curl --data "{\"safe\":\"keep\",\"password\":\"my\\\"SYNTHETIC_JSON\"}"`,
		];
		await Promise.all(
			titles.map((title, index) =>
				writeFile(
					path.join(todosDir, `aaaa000${index}.md`),
					`${JSON.stringify({ id: `aaaa000${index}`, title, status: "open" })}\n`,
				),
			),
		);

		await withEnv({ PI_TODO_PATH: todosDir }, async () => {
			const host = createFakeHost({ sessionId: "compaction-redaction-review-triggers", cwd });
			orchestratorExtension(host.pi, { contextDeltaOptions: { idSeed: "fixed", now: () => FIXED_NOW } });
			await host.fire("session_start", { reason: "startup" });
			await host.fire("session_compact", { reason: "manual" });

			const deliveries = host.messages.filter(
				(entry) => entry.message.customType === CONTEXT_DELTA_MESSAGE_TYPE,
			);
			assert.ok(
				deliveries.some((entry) => String(entry.message.content).includes('kind="progress"')),
				"the real compaction producer must emit its progress delta",
			);
			for (const persisted of [JSON.stringify(host.messages), JSON.stringify(host.appended)]) {
				assert.doesNotMatch(persisted, /SYNTHETIC_/u);
				assert.match(persisted, /\[redacted\]/u);
			}
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("review 2: compaction delivery and audit redact a shell-escaped Unicode password key", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "uce13-redaction-review-unicode-"));
	try {
		const todosDir = path.join(cwd, "todos");
		await mkdir(todosDir, { recursive: true });
		const title = String.raw`curl --data "{\"pass\\u0077ord\":\"SYNTHETIC_UNICODE\",\"safe\":\"keep\"}"`;
		await writeFile(
			path.join(todosDir, "aaaaaaaa.md"),
			`${JSON.stringify({ id: "aaaaaaaa", title, status: "open" })}\n`,
		);

		await withEnv({ PI_TODO_PATH: todosDir }, async () => {
			const host = createFakeHost({ sessionId: "compaction-redaction-review-unicode", cwd });
			orchestratorExtension(host.pi, { contextDeltaOptions: { idSeed: "fixed", now: () => FIXED_NOW } });
			await host.fire("session_start", { reason: "startup" });
			await host.fire("session_compact", { reason: "manual" });

			assert.ok(
				host.messages.some((entry) => String(entry.message.content).includes('kind="progress"')),
				"the real compaction producer must emit its progress delta",
			);
			for (const persisted of [JSON.stringify(host.messages), JSON.stringify(host.appended)]) {
				assert.doesNotMatch(persisted, /SYNTHETIC_UNICODE/u);
				assert.match(persisted, /\[redacted\]/u);
			}
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
