import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";

import { redactSecrets, sanitizeStructuredValue } from "../../orchestrator/advisor.ts";
import { captureCandidate } from "../../orchestrator/candidate.ts";
import { CONTEXT_DELTA_MESSAGE_TYPE } from "../../orchestrator/context-delta.ts";
import {
	MAX_DIAGNOSTIC_BYTES,
	STRICT_DIAGNOSTIC_SCHEMA,
	STRICT_QUARANTINE_SCHEMA,
	computeEnvironmentDigest,
	readEvidenceArtifact,
	replayEvidenceArtifact,
	storeDiagnosticArtifact,
	storeEvidenceArtifact,
	validateEvidenceArtifact,
} from "../../orchestrator/strict-evidence.ts";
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

async function strictEvidenceGit(repo: string, ...args: string[]): Promise<string> {
	return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function createStrictEvidenceRepo(repo: string, options: { untrackedText?: string } = {}) {
	await mkdir(repo, { recursive: true });
	await strictEvidenceGit(repo, "init", "-q");
	await strictEvidenceGit(repo, "config", "user.email", "test@example.com");
	await strictEvidenceGit(repo, "config", "user.name", "Test");
	await writeFile(path.join(repo, "base.txt"), "base\n");
	await writeFile(path.join(repo, "tracked.txt"), "old\n");
	await writeFile(path.join(repo, "remove-me.txt"), "gone\n");
	await writeFile(path.join(repo, "tool.sh"), "#!/bin/sh\necho old\n");
	await strictEvidenceGit(repo, "add", ".");
	await strictEvidenceGit(repo, "commit", "-qm", "base");
	const base = await strictEvidenceGit(repo, "rev-parse", "HEAD");
	await writeFile(path.join(repo, "head.txt"), "head\n");
	await strictEvidenceGit(repo, "add", "head.txt");
	await strictEvidenceGit(repo, "commit", "-qm", "head");
	const head = await strictEvidenceGit(repo, "rev-parse", "HEAD");
	await writeFile(path.join(repo, "tracked.txt"), "staged\n");
	await strictEvidenceGit(repo, "add", "tracked.txt");
	await writeFile(path.join(repo, "tracked.txt"), "working\n");
	await strictEvidenceGit(repo, "rm", "-q", "remove-me.txt");
	await chmod(path.join(repo, "tool.sh"), 0o755);
	await strictEvidenceGit(repo, "add", "tool.sh");
	const binary = Buffer.from([0, 1, 2, 255, 10, 13]);
	await writeFile(path.join(repo, "new.bin"), binary);
	await writeFile(path.join(repo, "new-note.txt"), options.untrackedText ?? "new note\n");
	await symlink("tracked.txt", path.join(repo, "new-link"));
	return { base, head, binary };
}

const SYNTHETIC_VERDICT_OUTPUT_DIGEST = createHash("sha256").update("focused ok\n").digest("hex");

function strictInput(
	snapshot: ReturnType<typeof captureCandidate>,
	overrides: Record<string, unknown> = {},
) {
	return {
		snapshot,
		commands: [],
		versions: {
			node: process.version,
			platform: process.platform,
			arch: process.arch,
			toolVersion: "test-tool/1.0",
			policyVersion: "strict-policy/v1",
		},
		environmentDigest: computeEnvironmentDigest({ PATH: "/usr/bin" }),
		loadObservations: [],
		verdicts: [],
		...overrides,
	};
}

test("W3-R3: strict evidence artifact is write-once, metadata-complete, and replays identity plus verdicts", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "strict-evidence-replay-"));
	const repo = path.join(root, "repo");
	const storeDir = path.join(root, "store");
	const replayRoot = path.join(root, "replay");
	try {
		await mkdir(replayRoot, { recursive: true });
		const { base, head, binary } = await createStrictEvidenceRepo(repo);
		const snapshot = captureCandidate(repo, base, "policy-v1");
		const envDigest = computeEnvironmentDigest({
			PATH: "/usr/bin",
			SECRET_KEY: "SYNTHETIC_ENV_SECRET",
			EMPTY: undefined,
		});
		assert.match(envDigest, /^[0-9a-f]{64}$/u);
		assert.equal(envDigest, computeEnvironmentDigest({ SECRET_KEY: "SYNTHETIC_ENV_SECRET", PATH: "/usr/bin" }));
		assert.ok(!envDigest.includes("SYNTHETIC"));

		const commands = [{
			id: "focused",
			executable: "node",
			args: ["--test", "focused.test.ts"],
			cwd: ".",
			timeoutMs: 30_000,
			maxOutputBytes: 8192,
			expectedTests: "focused.test.ts",
			successPattern: "pass",
		}];
		const input = strictInput(snapshot, {
			commands,
			environmentDigest: envDigest,
			loadObservations: [
				{ phase: "verify", metric: "host-load-1m", value: 0.42, unit: "load" },
				{ phase: "verify", metric: "duration", value: null, unit: "ms" },
			],
			verdicts: [{
				candidateId: snapshot.id,
				subject: "focused verification",
				commandId: "focused",
				status: "passed",
				exitCode: 0,
				outputDigest: SYNTHETIC_VERDICT_OUTPUT_DIGEST,
				summary: "focused tests passed",
			}],
		});
		const stored = storeEvidenceArtifact(storeDir, input);
		assert.equal(stored.candidateId, snapshot.id);
		assert.match(stored.digest, /^[0-9a-f]{64}$/u);
		assert.equal(stored.artifact.digest, stored.digest);
		assert.equal(path.basename(stored.path), `${snapshot.id}.json`);
		assert.equal((await lstat(stored.path)).mode & 0o077, 0, "artifact file must be private");
		assert.equal((await lstat(storeDir)).mode & 0o077, 0, "store root must be private");
		const storedBytes = await readFile(stored.path);
		assert.equal(storedBytes.length, stored.byteLength);

		const payload = stored.artifact.payload;
		assert.equal(payload.candidate.id, snapshot.id);
		assert.equal(payload.candidate.base, base);
		assert.equal(payload.candidate.head, head);
		assert.equal(payload.candidate.policyDigest, "policy-v1");
		assert.equal(payload.environmentDigest, envDigest);
		assert.equal(payload.versions.toolVersion, "test-tool/1.0");
		assert.equal(payload.commands[0]?.id, "focused");
		assert.equal(payload.commands[0]?.expectedTests, "focused.test.ts");
		assert.equal(payload.commands[0]?.successPattern, "pass");
		assert.deepEqual(payload.loadObservations.map((entry) => entry.metric), ["host-load-1m", "duration"]);
		assert.equal(payload.loadObservations[1]?.value, null);
		assert.equal(payload.verdicts[0]?.status, "passed");
		assert.equal(payload.verdicts[0]?.outputDigest, SYNTHETIC_VERDICT_OUTPUT_DIGEST);
		assert.ok(payload.files.some((entry) =>
			entry.path === "new.bin" &&
			entry.kind === "file" &&
			entry.untracked &&
			entry.mode === "100644" &&
			entry.sha256 === createHash("sha256").update(binary).digest("hex") &&
			entry.size === binary.length,
		));
		assert.ok(payload.files.some((entry) =>
			entry.path === "new-link" && entry.kind === "symlink" && entry.mode === "120000" && entry.untracked,
		));
		assert.ok(payload.files.some((entry) => entry.path === "remove-me.txt" && entry.kind === "deleted"));
		assert.ok(payload.files.some((entry) => entry.path === "tool.sh" && entry.mode === "100755"));

		const loaded = readEvidenceArtifact(storeDir, {
			candidateId: snapshot.id,
			digest: stored.digest,
			base,
			head,
			policyDigest: "policy-v1",
		});
		assert.equal(loaded.status, "ok");
		if (loaded.status === "ok") assert.deepEqual(loaded.artifact, stored.artifact);

		await assert.rejects(
			async () => storeEvidenceArtifact(storeDir, {
				...input,
				versions: { ...input.versions, policyVersion: "strict-policy/v2" },
			}),
			/write-once|overwrite|exists/iu,
		);
		assert.deepEqual(await readFile(stored.path), storedBytes, "write-once store must not overwrite");

		let observedCwd = "";
		const replay = await replayEvidenceArtifact(
			storeDir,
			{ candidateId: snapshot.id, digest: stored.digest, base, policyDigest: "policy-v1" },
			{
				sourceRepo: repo,
				workRoot: replayRoot,
				exec: async (spec, context) => {
					assert.equal(spec.id, "focused");
					observedCwd = context.cwd;
					assert.equal(await readFile(path.join(context.cwd, "tracked.txt"), "utf8"), "working\n");
					assert.equal(await readlink(path.join(context.cwd, "new-link")), "tracked.txt");
					assert.deepEqual(await readFile(path.join(context.cwd, "new.bin")), binary);
					await assert.rejects(readFile(path.join(context.cwd, "remove-me.txt")));
					assert.equal((await stat(path.join(context.cwd, "tool.sh"))).mode & 0o111, 0o111);
					return { status: "passed", exitCode: 0, outputDigest: SYNTHETIC_VERDICT_OUTPUT_DIGEST };
				},
			},
		);
		assert.equal(replay.status, "ok");
		assert.equal(replay.reproducedIdentity, true);
		if (replay.status === "ok") {
			assert.equal(replay.verification.matched, true);
			assert.equal(replay.verification.commands[0]?.status, "passed");
			assert.equal(replay.verification.commands[0]?.matched, true);
		}
		assert.ok(observedCwd.startsWith(replayRoot));
		await assert.rejects(stat(observedCwd), "disposable checkout must be removed by default");

		const mismatch = await replayEvidenceArtifact(
			storeDir,
			{ candidateId: snapshot.id, digest: stored.digest },
			{
				sourceRepo: repo,
				workRoot: replayRoot,
				exec: () => ({ status: "failed", exitCode: 1, outputDigest: SYNTHETIC_VERDICT_OUTPUT_DIGEST }),
			},
		);
		assert.equal(mismatch.status, "mismatch");
		assert.equal(mismatch.reproducedIdentity, true);
		if (mismatch.status === "mismatch") {
			assert.equal(mismatch.verification.matched, false);
			assert.equal(mismatch.verification.mismatches[0]?.commandId, "focused");
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("W3-R3: tampered, truncated, mismatched and stale artifacts are quarantined without repair", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "strict-evidence-quarantine-"));
	const repo = path.join(root, "repo");
	const storeDir = path.join(root, "store");
	try {
		const { base } = await createStrictEvidenceRepo(repo, {
			untrackedText: "SECRET_KEY=SYNTHETIC_QUARANTINE_SECRET\n",
		});
		const snapshot = captureCandidate(repo, base, "policy-v1");
		const stored = storeEvidenceArtifact(storeDir, strictInput(snapshot));
		const original = await readFile(stored.path, "utf8");
		const originalDigest = createHash("sha256").update(original).digest("hex");

		const wrongDigest = readEvidenceArtifact(storeDir, { candidateId: snapshot.id, digest: "0".repeat(64) });
		assert.equal(wrongDigest.status, "quarantined");
		if (wrongDigest.status === "quarantined") {
			assert.equal(wrongDigest.report.expectedDigest, "0".repeat(64));
			assert.equal(wrongDigest.report.observedDigest, originalDigest);
			assert.equal(wrongDigest.report.repaired, false);
			assert.equal(wrongDigest.report.originalPreserved, true);
			assert.equal(wrongDigest.report.reason, "digest-mismatch");
			const report = JSON.parse(await readFile(wrongDigest.reportPath, "utf8"));
			assert.equal(report.schema, STRICT_QUARANTINE_SCHEMA);
			assert.ok(!JSON.stringify(report).includes("SYNTHETIC_QUARANTINE_SECRET"));
		}
		assert.equal(await readFile(stored.path, "utf8"), original);

		const stale = readEvidenceArtifact(storeDir, {
			candidateId: snapshot.id,
			digest: stored.digest,
			base: snapshot.head,
		});
		assert.equal(stale.status, "quarantined");
		if (stale.status === "quarantined") assert.equal(stale.report.reason, "stale");

		const tampered = original.replace("strict-policy/v1", "strict-policy/v2");
		assert.notEqual(tampered, original);
		await writeFile(stored.path, tampered);
		const tamperedRead = readEvidenceArtifact(storeDir, { candidateId: snapshot.id, digest: stored.digest });
		assert.equal(tamperedRead.status, "quarantined");
		if (tamperedRead.status === "quarantined") {
			assert.match(tamperedRead.report.reason, /digest-mismatch|corrupted/u);
			assert.equal(tamperedRead.report.repaired, false);
		}
		assert.equal(await readFile(stored.path, "utf8"), tampered, "tampered artifact must not be repaired");

		const truncated = Buffer.from(original).subarray(0, Math.floor(original.length / 2));
		await writeFile(stored.path, truncated);
		const truncatedRead = readEvidenceArtifact(storeDir, { candidateId: snapshot.id, digest: stored.digest });
		assert.equal(truncatedRead.status, "quarantined");
		if (truncatedRead.status === "quarantined") assert.equal(truncatedRead.report.reason, "truncated");
		assert.deepEqual(await readFile(stored.path), truncated, "truncated artifact must not be repaired");

		await writeFile(stored.path, original);
		const foreignId = "a".repeat(64);
		await writeFile(path.join(storeDir, "artifacts", `${foreignId}.json`), original);
		const foreign = readEvidenceArtifact(storeDir, { candidateId: foreignId, digest: stored.digest });
		assert.equal(foreign.status, "quarantined");
		if (foreign.status === "quarantined") assert.equal(foreign.report.reason, "candidate-mismatch");

		const reports = await readdir(path.join(storeDir, "quarantine"));
		assert.ok(reports.length >= 4, "each rejection must leave a quarantine report");
		for (const reportName of reports) {
			const reportText = await readFile(path.join(storeDir, "quarantine", reportName), "utf8");
			assert.ok(!reportText.includes("SYNTHETIC_QUARANTINE_SECRET"), reportName);
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("W3-R3: sanitized diagnostics are bounded, redacted and explicitly not replay sources", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "strict-evidence-diagnostic-"));
	const repo = path.join(root, "repo");
	const storeDir = path.join(root, "store");
	try {
		const { base } = await createStrictEvidenceRepo(repo, {
			untrackedText: [
				"SECRET_KEY=SYNTHETIC_DIAG_SECRET",
				"Authorization: token SYNTHETIC_AUTH_SECRET",
				"keep me",
			].join("\n") + "\n",
		});
		await writeFile(path.join(repo, "big-note.txt"), "A".repeat(80 * 1024));
		const snapshot = captureCandidate(repo, base, "policy-v1");
		const stored = storeEvidenceArtifact(storeDir, strictInput(snapshot, {
			environmentDigest: computeEnvironmentDigest({ SECRET_KEY: "SYNTHETIC_ENV_SECRET" }),
			verdicts: [{
				candidateId: snapshot.id,
				subject: "security-review",
				status: "blocked",
				summary: "password=SYNTHETIC_SUMMARY_SECRET",
			}],
		}));
		assert.ok(!JSON.stringify(stored.artifact).includes("SYNTHETIC_ENV_SECRET"));
		assert.ok(!JSON.stringify(stored.artifact).includes("SYNTHETIC_SUMMARY_SECRET"));

		const diagnosticStored = storeDiagnosticArtifact(storeDir, stored.artifact);
		assert.equal(diagnosticStored.candidateId, snapshot.id);
		assert.ok(diagnosticStored.byteLength <= MAX_DIAGNOSTIC_BYTES);
		const diagnosticText = await readFile(diagnosticStored.path, "utf8");
		assert.ok(Buffer.byteLength(diagnosticText) <= MAX_DIAGNOSTIC_BYTES);
		for (const secret of [
			"SYNTHETIC_DIAG_SECRET",
			"SYNTHETIC_AUTH_SECRET",
			"SYNTHETIC_ENV_SECRET",
			"SYNTHETIC_SUMMARY_SECRET",
		]) {
			assert.ok(!diagnosticText.includes(secret), `diagnostic leaked ${secret}`);
		}
		assert.match(diagnosticText, /\[redacted\]/u);

		const diagnostic = JSON.parse(diagnosticText);
		assert.equal(diagnostic.schema, STRICT_DIAGNOSTIC_SCHEMA);
		assert.equal(diagnostic.authoritative, false);
		assert.equal(diagnostic.replayable, false);
		assert.equal(diagnostic.sourceArtifactDigest, stored.digest);
		assert.equal("snapshot" in diagnostic, false);
		assert.equal("payload" in diagnostic, false);
		assert.equal(diagnostic.bounds.truncated, true);
		assert.throws(() => validateEvidenceArtifact(diagnostic, stored.digest), /artifact|schema/iu);

		const before = await readFile(diagnosticStored.path);
		await assert.rejects(
			async () => storeDiagnosticArtifact(storeDir, stored.artifact),
			/write-once|overwrite|exists/iu,
		);
		assert.deepEqual(await readFile(diagnosticStored.path), before);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("W3-R3: strict evidence rejects credential-bearing specs and stores only redacted verdict text", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "strict-evidence-validation-"));
	const repo = path.join(root, "repo");
	const storeDir = path.join(root, "store");
	try {
		const { base } = await createStrictEvidenceRepo(repo);
		const snapshot = captureCandidate(repo, base, "policy-v1");
		const baseInput = strictInput(snapshot);

		await assert.rejects(
			async () => storeEvidenceArtifact(storeDir, strictInput(snapshot, {
				commands: [{
					id: "bad",
					executable: "node",
					args: ["--password=SYNTHETIC_CMD_SECRET"],
					cwd: ".",
					timeoutMs: 1000,
					maxOutputBytes: 1024,
				}],
			})),
			/credential|secret/iu,
		);
		await assert.rejects(
			async () => storeEvidenceArtifact(storeDir, strictInput(snapshot, { environmentDigest: "not-a-digest" })),
			/environment digest/iu,
		);
		await assert.rejects(
			async () => storeEvidenceArtifact(storeDir, strictInput(snapshot, {
				commands: [
					{ id: "dup", executable: "node", args: [], cwd: ".", timeoutMs: 1000, maxOutputBytes: 1024 },
					{ id: "dup", executable: "node", args: [], cwd: ".", timeoutMs: 1000, maxOutputBytes: 1024 },
				],
			})),
			/duplicate/iu,
		);

		const stored = storeEvidenceArtifact(storeDir, strictInput(snapshot, {
			verdicts: [{
				candidateId: snapshot.id,
				subject: "review",
				status: "blocked",
				summary: "Authorization: token SYNTHETIC_VERDICT_SECRET",
			}],
		}));
		assert.ok(!JSON.stringify(stored.artifact).includes("SYNTHETIC_VERDICT_SECRET"));
		assert.match(stored.artifact.payload.verdicts[0]?.summary ?? "", /\[redacted\]/u);
		assert.equal(baseInput.commands.length, 0);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
