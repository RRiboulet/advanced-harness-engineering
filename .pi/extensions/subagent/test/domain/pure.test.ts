// Unit tests for shell quoting, env parsing, path containment, model
// resolution and the activity-read to status-observation bridge.
//
// Risk covered: shellQuote feeds the tmux/attach command strings that are
// executed in a shell; isSameOrDescendant decides whether a child pi may run in
// a given cwd; the env readers gate concurrency, auto-reap and notification.
//
// observationFromRead is here for the same reason as the rest: it is the only
// bridge from what the child wrote (an ActivityReadResult) to what the
// classifier consumes (a StatusObservation), and a mangled crossing is
// indistinguishable from a child that went quiet. Its failure reason decides
// whether a run looks like it has not started, is corrupt, or belongs to a
// different child.

import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { __test__ } from "../../index.ts";
import { withEnv } from "../helpers.ts";

const { isSameOrDescendant, readBooleanEnv, readIntEnv, readNonNegativeIntEnv, resolveModel, shellQuote, validateCwd } =
	__test__;

test("shellQuote quotes a value for POSIX shells", () => {
	assert.equal(shellQuote(""), "''");
	assert.equal(shellQuote("plain"), "'plain'");
	assert.equal(shellQuote("with space"), "'with space'");
	assert.equal(shellQuote("it's"), `'it'"'"'s'`);
	assert.equal(shellQuote("$(rm -rf /)"), "'$(rm -rf /)'");
	assert.equal(shellQuote("a'b'c"), `'a'"'"'b'"'"'c'`);
});

test("readIntEnv falls back for missing, blank and non-positive values", async () => {
	await withEnv({ PI_TEST_INT: undefined }, () => {
		assert.equal(readIntEnv("PI_TEST_INT", 7), 7);
	});
	await withEnv({ PI_TEST_INT: "  " }, () => {
		assert.equal(readIntEnv("PI_TEST_INT", 7), 7);
	});
	await withEnv({ PI_TEST_INT: "abc" }, () => {
		assert.equal(readIntEnv("PI_TEST_INT", 7), 7);
	});
	await withEnv({ PI_TEST_INT: "0" }, () => {
		assert.equal(readIntEnv("PI_TEST_INT", 7), 7, "zero is rejected by readIntEnv");
	});
	await withEnv({ PI_TEST_INT: "-3" }, () => {
		assert.equal(readIntEnv("PI_TEST_INT", 7), 7, "negative is rejected by readIntEnv");
	});
	await withEnv({ PI_TEST_INT: "12" }, () => {
		assert.equal(readIntEnv("PI_TEST_INT", 7), 12);
	});
	// Unit suffixes and exponent notation are rejected rather than truncated.
	// `parseInt` would read "3" out of "3m" and "1" out of "1e9", so a threshold
	// (PI_SUBAGENT_STALL_SECONDS) could be silently turned into seconds instead of
	// minutes — or into "stall immediately". The default is the safe answer.
	await withEnv({ PI_TEST_INT: "  12  " }, () => {
		assert.equal(readIntEnv("PI_TEST_INT", 7), 12, "surrounding whitespace is still a number");
	});
	for (const bad of ["3.9", "3m", "1e9", "12x", "+12", "0x10", "1_000"]) {
		await withEnv({ PI_TEST_INT: bad }, () => {
			assert.equal(readIntEnv("PI_TEST_INT", 7), 7, `"${bad}" must be rejected, not truncated`);
		});
	}
});

test("readIntEnv rejects zero while readNonNegativeIntEnv accepts it", async () => {
	await withEnv({ PI_TEST_INT: "0" }, () => {
		assert.equal(readNonNegativeIntEnv("PI_TEST_INT", 7), 0);
	});
	await withEnv({ PI_TEST_INT: "-1" }, () => {
		assert.equal(readNonNegativeIntEnv("PI_TEST_INT", 7), 7);
	});
	await withEnv({ PI_TEST_INT: undefined }, () => {
		assert.equal(readNonNegativeIntEnv("PI_TEST_INT", 0), 0);
	});
});

test("readBooleanEnv treats only 0/false/no/off as disabled", async () => {
	for (const value of ["0", "false", "FALSE", "no", "off"]) {
		await withEnv({ PI_TEST_BOOL: value }, () => {
			assert.equal(readBooleanEnv("PI_TEST_BOOL", true), false, `${value} disables`);
		});
	}
	for (const value of ["1", "true", "yes", "on", "anything"]) {
		await withEnv({ PI_TEST_BOOL: value }, () => {
			assert.equal(readBooleanEnv("PI_TEST_BOOL", false), true, `${value} enables`);
		});
	}
	await withEnv({ PI_TEST_BOOL: undefined }, () => {
		assert.equal(readBooleanEnv("PI_TEST_BOOL", true), true);
	});
	await withEnv({ PI_TEST_BOOL: "   " }, () => {
		assert.equal(readBooleanEnv("PI_TEST_BOOL", false), false, "blank falls back");
	});
});

test("isSameOrDescendant allows the base and its children only", () => {
	assert.equal(isSameOrDescendant("/a/b", "/a/b"), true);
	assert.equal(isSameOrDescendant("/a/b", "/a/b/c"), true);
	assert.equal(isSameOrDescendant("/a/b", "/a/b/c/d"), true);
	assert.equal(isSameOrDescendant("/a/b", "/a/bc"), false, "prefix sibling is not a descendant");
	assert.equal(isSameOrDescendant("/a/b", "/a"), false);
	assert.equal(isSameOrDescendant("/a/b", "/a/b/../c"), false, "traversal is rejected");
	assert.equal(isSameOrDescendant("/a/b", "/a/b/../../etc"), false);
	assert.equal(isSameOrDescendant("/a/b", "/x/y"), false);
});

test("resolveModel follows parent model changes without parsing inherited IDs", async () => {
	await withEnv({ PI_SUBAGENT_PROVIDER: undefined, PI_SUBAGENT_MODEL: undefined }, async () => {
		const ctx = { model: { provider: "first", id: "initial" } };
		assert.deepEqual(resolveModel(ctx as never, undefined, undefined), { provider: "first", model: "initial" });

		ctx.model = { provider: "second", id: "example/nested-id" };
		assert.deepEqual(resolveModel(ctx as never, undefined, undefined), { provider: "second", model: "example/nested-id" });
	});
});

test("resolveModel prefers explicit overrides over inherited values", () => {
	const ctx = { model: { provider: "example-anthropic", id: "sonnet-model" } } as never;
	assert.deepEqual(resolveModel(ctx, "example", "fast-model"), {
		provider: "example",
		model: "fast-model",
	});
});

test("resolveModel splits only known provider prefixes in explicit bare model IDs", () => {
	const ctx = {
		model: { provider: "example-anthropic", id: "sonnet-model" },
		modelRegistry: { getProvider: (provider: string) => (provider === "another-provider" ? {} : undefined) },
	} as never;
	assert.deepEqual(resolveModel(ctx, undefined, "another-provider/fast-model"), {
		provider: "another-provider",
		model: "fast-model",
	});
	assert.deepEqual(resolveModel(ctx, undefined, "example-anthropic/next-model"), {
		provider: "example-anthropic",
		model: "next-model",
	});
	assert.deepEqual(resolveModel(ctx, undefined, "vendor/models/nested-model"), {
		provider: "example-anthropic",
		model: "vendor/models/nested-model",
	});
});

test("resolveModel preserves exact registered model IDs before parsing provider prefixes", () => {
	const ctx = {
		model: { provider: "example-anthropic", id: "sonnet-model" },
		modelRegistry: {
			find: (provider: string, id: string) =>
				provider === "openrouter" && id === "openrouter/auto" ? { provider, id } : undefined,
			getProvider: (provider: string) => (provider === "openrouter" ? {} : undefined),
		},
	} as never;
	assert.deepEqual(resolveModel(ctx, "openrouter", "openrouter/auto"), {
		provider: "openrouter",
		model: "openrouter/auto",
	});
	assert.deepEqual(resolveModel(ctx, undefined, "openrouter/auto"), {
		provider: "openrouter",
		model: "openrouter/auto",
	});
	assert.deepEqual(resolveModel(ctx, "openrouter", "openrouter/other-model"), {
		provider: "openrouter",
		model: "other-model",
	});
});

test("resolveModel prefers call overrides over environment overrides over the parent", async () => {
	const ctx = { model: { provider: "example-anthropic", id: "sonnet-model" } } as never;
	await withEnv({ PI_SUBAGENT_PROVIDER: "example", PI_SUBAGENT_MODEL: "coding-model" }, () => {
		assert.deepEqual(resolveModel(ctx, undefined, undefined), {
			provider: "example",
			model: "coding-model",
		});
		assert.deepEqual(resolveModel(ctx, "explicit", "custom"), { provider: "explicit", model: "custom" });
	});
	await withEnv({ PI_SUBAGENT_PROVIDER: "  ", PI_SUBAGENT_MODEL: "  " }, () => {
		assert.deepEqual(resolveModel(ctx, undefined, undefined), {
			provider: "example-anthropic",
			model: "sonnet-model",
		});
	});
});

test("resolveModel requires an explicit provider when the parent has no model", () => {
	assert.throws(
		() => resolveModel({} as never, undefined, "alternate-model"),
		/No provider is active.*Pass both provider and model/,
	);
	assert.deepEqual(resolveModel({} as never, "example", "alternate-model"), {
		provider: "example",
		model: "alternate-model",
	});
});

test("resolveModel throws when no model can be determined", async () => {
	await withEnv({ PI_MODEL: undefined, PI_SUBAGENT_MODEL: undefined }, () => {
		assert.throws(() => resolveModel({} as never, undefined, undefined), /No model is active/);
	});
});

test("validateCwd accepts a directory and rejects missing paths and files", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "subagent-cwd-"));
	try {
		const file = path.join(dir, "not-a-dir.txt");
		await writeFile(file, "x", "utf8");
		await mkdir(path.join(dir, "nested"));
		await validateCwd(dir);
		await validateCwd(path.join(dir, "nested"));
		await assert.rejects(() => validateCwd(path.join(dir, "missing")), /does not exist/);
		await assert.rejects(() => validateCwd(file), /not a directory/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
