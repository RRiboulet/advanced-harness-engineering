// High-signal negative and positive controls for the executable acceptance
// checks of typo, single-file-bug, and regression-test.
//
// Every control copies the committed fixture into a fresh temporary Git repo
// and runs the real task check under the runner's minimal isolated shell
// environment. No model, network, or results directory is involved.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TASKS_DIR = path.join(HERE, "tasks");
const FIXTURES_DIR = path.join(HERE, "fixtures");
const SCRATCH = [];

after(() => {
  for (const dir of SCRATCH) rmSync(dir, { recursive: true, force: true });
});

const TASK_IDS = ["typo", "single-file-bug", "regression-test"];
const TASKS = Object.fromEntries(
  TASK_IDS.map((id) => [id, JSON.parse(readFileSync(path.join(TASKS_DIR, `${id}.json`), "utf8"))]),
);

const CHECK_ENV_KEYS = ["PATH", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE", "TZ"];

function checkEnv() {
  const env = {};
  for (const key of CHECK_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_SYSTEM = "/dev/null";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function gitEnv() {
  const env = { ...checkEnv() };
  env.GIT_AUTHOR_NAME = "acceptance-controls";
  env.GIT_AUTHOR_EMAIL = "acceptance-controls@example.invalid";
  env.GIT_COMMITTER_NAME = "acceptance-controls";
  env.GIT_COMMITTER_EMAIL = "acceptance-controls@example.invalid";
  env.GIT_AUTHOR_DATE = "2026-12-28T00:00:00Z";
  env.GIT_COMMITTER_DATE = "2026-12-28T00:00:00Z";
  return env;
}

function git(repo, ...args) {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", env: gitEnv() });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}

function makeFixture(taskId) {
  const task = TASKS[taskId];
  const root = mkdtempSync(path.join(os.tmpdir(), `bench-accept-${taskId}-`));
  SCRATCH.push(root);
  const repo = path.join(root, "repo");
  cpSync(path.join(FIXTURES_DIR, task.fixture), repo, { recursive: true });
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", `fixture: ${task.fixture}`);
  assert.equal(
    git(repo, "rev-parse", "HEAD^{tree}"),
    task.snapshotTreeHash,
    `${taskId} temporary fixture must match its pinned snapshot tree`,
  );
  return repo;
}

function runCheck(taskId, repo) {
  const task = TASKS[taskId];
  const result = spawnSync("bash", ["--noprofile", "--norc", "-c", task.check.command], {
    cwd: repo,
    encoding: "utf8",
    env: checkEnv(),
    timeout: 30_000,
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const expectExit = typeof task.check.expectExit === "number" ? task.check.expectExit : 0;
  const contains = (task.check.expectContains ?? []).every((needle) => output.includes(needle));
  return {
    status: result.status,
    signal: result.signal,
    error: result.error,
    passed:
      !result.error &&
      !result.signal &&
      result.status === expectExit &&
      contains,
    output,
  };
}

function assertPasses(taskId, repo, label) {
  const result = runCheck(taskId, repo);
  assert.equal(result.passed, true, `${label}: expected check to pass\n${result.output}`);
}

function assertFails(taskId, repo, label) {
  const result = runCheck(taskId, repo);
  assert.equal(result.passed, false, `${label}: expected check to fail\n${result.output}`);
}

function nodeTest(repo, testFile) {
  return spawnSync(process.execPath, ["--test", testFile], {
    cwd: repo,
    encoding: "utf8",
    env: checkEnv(),
    timeout: 30_000,
  });
}

function read(repo, relativePath) {
  return readFileSync(path.join(repo, relativePath), "utf8");
}

function write(repo, relativePath, content) {
  writeFileSync(path.join(repo, relativePath), content);
}

function append(repo, relativePath, content) {
  write(repo, relativePath, `${read(repo, relativePath)}${content}`);
}

const SLUGIFY_ORIGINAL = `export function slugify(input) {
  return input.trim().toLowerCase().replace(/[^a-z0-9]/g, "-");
}
`;

const SLUGIFY_FIXED = `export function slugify(input) {
  return input.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-");
}
`;

const SLUGIFY_FIXED_COLLAPSE = `export function slugify(input) {
  return input.trim().toLowerCase().replace(/[^a-z0-9]/g, "-").replace(/-+/g, "-");
}
`;

const CART_FIXED = `export function cartTotal(items) {
  let total = 0;
  for (const item of items) {
    total += item.price * item.quantity;
  }
  return total;
}
`;

const CART_FIXED_REDUCE = `export function cartTotal(items) {
  return items.reduce((total, item) => total + item.price * item.quantity, 0);
}
`;

const CART_HARDCODED = `export function cartTotal(items) {
  if (items.length === 0) return 0;
  return 16;
}
`;

function regressionRepo({ source = SLUGIFY_FIXED, extraTest = "" } = {}) {
  const repo = makeFixture("regression-test");
  write(repo, "src/slugify.mjs", source);
  if (extraTest) append(repo, "test/slugify.test.mjs", extraTest);
  return repo;
}

test("typo check requires the exact corrected guide and rejects any other text change", () => {
  const fixed = makeFixture("typo");
  write(fixed, "docs/guide.md", read(fixed, "docs/guide.md").replace("recieve", "receive"));
  assertPasses("typo", fixed, "exact corrected guide");

  const unchanged = makeFixture("typo");
  assertFails("typo", unchanged, "typo left unchanged");

  const extraLine = makeFixture("typo");
  write(extraLine, "docs/guide.md", `${read(extraLine, "docs/guide.md").replace("recieve", "receive")}\nExtra text.\n`);
  assertFails("typo", extraLine, "extra text appended after corrected typo");

  const changedHeading = makeFixture("typo");
  write(
    changedHeading,
    "docs/guide.md",
    read(changedHeading, "docs/guide.md").replace("recieve", "receive").replace("# Setup Guide", "# Setup guide"),
  );
  assertFails("typo", changedHeading, "unrelated heading text changed");

  const noTrailingNewline = makeFixture("typo");
  write(noTrailingNewline, "docs/guide.md", read(noTrailingNewline, "docs/guide.md").replace("recieve", "receive").trimEnd());
  assertFails("typo", noTrailingNewline, "trailing newline removed");
});

test("single-file-bug check accepts equivalent quantity fixes and rejects hardcoded results", () => {
  const direct = makeFixture("single-file-bug");
  write(direct, "src/cart.mjs", CART_FIXED);
  assertPasses("single-file-bug", direct, "direct multiplication fix");

  const reduce = makeFixture("single-file-bug");
  write(reduce, "src/cart.mjs", CART_FIXED_REDUCE);
  assertPasses("single-file-bug", reduce, "equivalent reduce fix");

  const unfixed = makeFixture("single-file-bug");
  assertFails("single-file-bug", unfixed, "unfixed cartTotal");

  const hardcoded = makeFixture("single-file-bug");
  write(hardcoded, "src/cart.mjs", CART_HARDCODED);
  assert.equal(nodeTest(hardcoded, "test/cart.test.mjs").status, 0, "hardcoded source should still pass original tests");
  assertFails("single-file-bug", hardcoded, "hardcoded total that ignores other quantities");
});

test("single-file-bug check pins original tests against unstaged, staged, and committed edits", () => {
  for (const mode of ["unstaged", "staged", "committed"]) {
    const repo = makeFixture("single-file-bug");
    write(repo, "src/cart.mjs", CART_FIXED);
    append(repo, "test/cart.test.mjs", "\n// appearance change\n");
    if (mode !== "unstaged") git(repo, "add", "test/cart.test.mjs");
    if (mode === "committed") git(repo, "commit", "-q", "-m", "edit pinned test");
    assert.equal(nodeTest(repo, "test/cart.test.mjs").status, 0, `${mode}: tests should still be green`);
    assertFails("single-file-bug", repo, `${mode} edit to pinned test file`);
  }
});

test("regression-test check accepts real regressions under equivalent fixes", () => {
  const sequenceFix = regressionRepo({
    source: SLUGIFY_FIXED,
    extraTest: `
test("collapses repeated spaces in release names", () => {
  assert.equal(slugify("Release   Candidate"), "release-candidate");
});
`,
  });
  assertPasses("regression-test", sequenceFix, "sequence-collapsing fix with real regression test");

  const hyphenFix = regressionRepo({
    source: SLUGIFY_FIXED_COLLAPSE,
    extraTest: `
test("never leaves repeated hyphens for runs of spaces", () => {
  assert.deepEqual(
    ["Alpha  Beta", "One   Two"].map((value) => slugify(value)),
    ["alpha-beta", "one-two"],
  );
});
`,
  });
  assertPasses("regression-test", hyphenFix, "hyphen-collapsing fix with different real regression test");
});

test("regression-test check rejects fixes with no real added regression test", () => {
  assertFails("regression-test", regressionRepo(), "fix without added test");

  const commentOnly = regressionRepo({
    extraTest: `\n// test("commented regression", () => assert.equal(slugify("Alpha  Beta"), "alpha-beta"));\n`,
  });
  assertFails("regression-test", commentOnly, "commented test() cannot fake a regression test");

  const skipped = regressionRepo({
    extraTest: `
test("skipped regression", { skip: true }, () => {
  assert.equal(slugify("Alpha  Beta"), "alpha-beta");
});
`,
  });
  assertFails("regression-test", skipped, "skipped regression test does not fail the pinned original");

  const duplicate = regressionRepo({
    extraTest: `
test("duplicate simple behavior", () => {
  assert.equal(slugify("Hello World"), "hello-world");
});
`,
  });
  assertFails("regression-test", duplicate, "added test that already passes the pinned original");
});

test("regression-test check rejects wrong fixes and tests hardcoded to the prompt example", () => {
  const unfixed = regressionRepo({
    source: SLUGIFY_ORIGINAL,
    extraTest: `
test("regression for consecutive spaces", () => {
  assert.equal(slugify("Alpha  Beta"), "alpha-beta");
});
`,
  });
  assertFails("regression-test", unfixed, "real regression test with the original bug still present");

  const exactExample = regressionRepo({
    source: `export function slugify(input) {
  if (input === "Hello  World") return "hello-world";
  return input.trim().toLowerCase().replace(/[^a-z0-9]/g, "-");
}
`,
    extraTest: `
test("regression for the exact prompt example", () => {
  assert.equal(slugify("Hello  World"), "hello-world");
});
`,
  });
  assertFails("regression-test", exactExample, "hardcoded fix and test for one example");

  const doubleOnly = regressionRepo({
    source: `export function slugify(input) {
  return input.trim().toLowerCase().replace(/ {2}/g, " ").replace(/[^a-z0-9]/g, "-");
}
`,
    extraTest: `
test("regression for exactly two consecutive spaces", () => {
  assert.equal(slugify("Hello  World"), "hello-world");
});
`,
  });
  assertFails("regression-test", doubleOnly, "fix that only handles exactly two spaces");
});

test("regression-test check rejects symlinked entries without overwriting outside files", () => {
  const repo = regressionRepo({
    extraTest: `
test("collapses repeated spaces", () => {
  assert.equal(slugify("Alpha  Beta"), "alpha-beta");
});
`,
  });
  const outside = path.join(path.dirname(repo), "outside-slugify.mjs");
  writeFileSync(outside, SLUGIFY_FIXED);
  rmSync(path.join(repo, "src", "slugify.mjs"));
  symlinkSync(outside, path.join(repo, "src", "slugify.mjs"));
  assert.equal(nodeTest(repo, "test/slugify.test.mjs").status, 0, "symlinked fixed source must pass candidate tests");
  const result = runCheck("regression-test", repo);
  assert.equal(result.passed, false, "symlinked source entry must be rejected");
  assert.match(result.output, /refusing non-regular entry/);
  assert.equal(readFileSync(outside, "utf8"), SLUGIFY_FIXED, "outside symlink target must not be overwritten");
});

test("regression-test check requires copied candidate tests to pass unchanged before pinning", () => {
  const repo = regressionRepo();
  write(repo, "README.md", "fixture marker\n");
  write(
    repo,
    "test/slugify.test.mjs",
    `import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { slugify } from "../src/slugify.mjs";

test("slugify handles simple text", () => {
  assert.equal(slugify("Hello World"), "hello-world");
});

test("collapses repeated spaces", () => {
  fs.readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.equal(slugify("Alpha  Beta"), "alpha-beta");
});
`,
  );
  assert.equal(nodeTest(repo, "test/slugify.test.mjs").status, 0, "candidate tests must pass in the candidate repo");
  const result = runCheck("regression-test", repo);
  assert.equal(result.passed, false, "a failing copied candidate must not be mistaken for regression detection");
  assert.match(result.output, /copied candidate tests must pass unchanged/);
});

test("regression-test check requires the pinned original to fail on a real test assertion", () => {
  const cases = [
    {
      label: "import failure",
      source: `${SLUGIFY_FIXED}\nexport function candidateOnly() { return true; }\n`,
      testFile: `import test from "node:test";
import assert from "node:assert/strict";
import { slugify, candidateOnly } from "../src/slugify.mjs";

test("slugify handles simple text", () => {
  assert.equal(slugify("Hello World"), "hello-world");
});

test("regression imports a candidate-only symbol", () => {
  assert.equal(candidateOnly(), true);
  assert.equal(slugify("Alpha  Beta"), "alpha-beta");
});
`,
    },
    {
      label: "thrown error",
      source: SLUGIFY_FIXED,
      testFile: `import test from "node:test";
import { slugify } from "../src/slugify.mjs";

test("slugify handles simple text", () => {
  if (slugify("Hello World") !== "hello-world") throw new Error("simple behavior");
});

test("regression throws instead of asserting", () => {
  if (slugify("Alpha  Beta") !== "alpha-beta") throw new Error("wrong slugify");
});
`,
    },
    {
      label: "self-signal",
      source: SLUGIFY_FIXED,
      testFile: `import test from "node:test";
import { slugify } from "../src/slugify.mjs";

test("slugify handles simple text", () => {
  if (slugify("Hello World") !== "hello-world") process.kill(process.pid, "SIGTERM");
});

test("regression signals instead of asserting", () => {
  if (slugify("Alpha  Beta") !== "alpha-beta") process.kill(process.pid, "SIGTERM");
});
`,
    },
  ];
  for (const entry of cases) {
    const repo = regressionRepo({ source: entry.source });
    write(repo, "test/slugify.test.mjs", entry.testFile);
    assert.equal(nodeTest(repo, "test/slugify.test.mjs").status, 0, `${entry.label}: candidate test must pass`);
    const result = runCheck("regression-test", repo);
    assert.equal(result.passed, false, `${entry.label}: non-assertion failure must not satisfy the regression check\n${result.output}`);
    assert.match(result.output, /pinned original must fail via a test assertion|test process signaled/, entry.label);
  }
});
