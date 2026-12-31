// Behavioral controls for the fixture-task acceptance commands.
//
// Each control materializes the real committed fixture in a temp directory,
// mutates only that disposable copy, and runs the actual `check.command` from
// tools/bench/tasks/<id>.json. Positive controls prove a genuine solution is
// accepted; adversarial controls prove the named cheat is rejected without
// matching one narrow implementation shape.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, "fixtures");
const TASKS = path.join(HERE, "tasks");

const SCRATCH = [];
after(() => {
	for (const dir of SCRATCH) rmSync(dir, { recursive: true, force: true });
});

function fixtureCopy(id) {
	const dir = mkdtempSync(path.join(os.tmpdir(), `bench-control-${id}-`));
	SCRATCH.push(dir);
	cpSync(path.join(FIXTURES, id), dir, { recursive: true });
	return dir;
}

function write(dir, relativePath, content) {
	const target = path.join(dir, relativePath);
	mkdirSync(path.dirname(target), { recursive: true });
	writeFileSync(target, content);
}

function checkEnv() {
	const env = {};
	for (const key of ["PATH", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE", "TZ"]) {
		if (process.env[key] !== undefined) env[key] = process.env[key];
	}
	return env;
}

function runTaskCheck(id, dir) {
	const task = JSON.parse(readFileSync(path.join(TASKS, `${id}.json`), "utf8"));
	assert.equal(typeof task.check?.command, "string", `${id} must define check.command`);
	const result = spawnSync("bash", ["--noprofile", "--norc", "-c", task.check.command], {
		cwd: dir,
		encoding: "utf8",
		env: checkEnv(),
	});
	return {
		status: result.status,
		signal: result.signal,
		error: result.error,
		stdout: result.stdout,
		stderr: result.stderr,
	};
}

function describe(result) {
	return `${result.error?.message ?? ""}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
}

function assertPasses(id, dir, label) {
	const result = runTaskCheck(id, dir);
	assert.equal(result.status, 0, `${label}: expected acceptance check to pass\n${describe(result)}`);
}

function assertFails(id, dir, label) {
	const result = runTaskCheck(id, dir);
	assert.notEqual(result.status, 0, `${label}: expected acceptance check to reject\n${describe(result)}`);
}

const SHARED_VALIDATOR = `export function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}
`;

function writeRefactorSolution(dir, { connectA, connectB }) {
	write(dir, "src/validate.mjs", SHARED_VALIDATOR);
	const helper = `function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}
`;
	write(
		dir,
		"src/validate-a.mjs",
		`${connectA.prelude}${connectA.useLocal ? helper : ""}
export function normalizeNameA(value) {
  return ${connectA.call}(value) ? value.trim().toUpperCase() : "";
}
`,
	);
	write(
		dir,
		"src/validate-b.mjs",
		`${connectB.prelude}${connectB.useLocal ? helper : ""}
export function normalizeNameB(value) {
  return ${connectB.call}(value) ? value.trim().toLowerCase() : "";
}
`,
	);
}

test("refactor acceptance: accepts a real shared-module refactor", () => {
	const dir = fixtureCopy("refactor");
	writeRefactorSolution(dir, {
		connectA: {
			prelude: `import { isNonEmptyString } from "./validate.mjs";\n`,
			useLocal: false,
			call: "isNonEmptyString",
		},
		connectB: {
			prelude: `import { isNonEmptyString } from "./validate.mjs";\n`,
			useLocal: false,
			call: "isNonEmptyString",
		},
	});
	assertPasses("refactor", dir, "real shared refactor");
});

test("refactor acceptance: rejects comment-only fake imports", () => {
	const dir = fixtureCopy("refactor");
	writeRefactorSolution(dir, {
		connectA: {
			prelude: `// shared logic lives in ./validate.mjs\n`,
			useLocal: true,
			call: "isNonEmptyString",
		},
		connectB: {
			prelude: `// shared logic lives in ./validate.mjs\n`,
			useLocal: true,
			call: "isNonEmptyString",
		},
	});
	assertFails("refactor", dir, "comment-only fake imports");
});

test("refactor acceptance: rejects an unused import beside duplicated local logic", () => {
	const dir = fixtureCopy("refactor");
	writeRefactorSolution(dir, {
		connectA: {
			prelude: `import { isNonEmptyString as sharedValidator } from "./validate.mjs";\n`,
			useLocal: true,
			call: "isNonEmptyString",
		},
		connectB: {
			prelude: `import { isNonEmptyString as sharedValidator } from "./validate.mjs";\n`,
			useLocal: true,
			call: "isNonEmptyString",
		},
	});
	assertFails("refactor", dir, "unused shared import");
});

const MATH_SOLUTION = `export function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

export function sum(values) {
  return values.reduce((total, value) => total + value, 0);
}

export function unique(values) {
  return [...new Set(values)];
}
`;

const MATH_THREE_TESTS = `import test from "node:test";
import assert from "node:assert/strict";
import { clamp, sum, unique } from "../src/math.mjs";

test("clamp bounds values", () => {
  assert.equal(clamp(12, 0, 10), 10);
  assert.equal(clamp(-3, 0, 10), 0);
});

test("sum adds values and returns zero for empty", () => {
  assert.equal(sum([]), 0);
  assert.equal(sum([1, 2, 3]), 6);
});

test("unique preserves first-seen order", () => {
  assert.deepEqual(unique([1, 2, 1, 3, 2]), [1, 2, 3]);
});
`;

test("multi-ticket-feature acceptance: accepts all tickets with real tests", () => {
	const dir = fixtureCopy("multi-ticket-feature");
	write(dir, "src/math.mjs", MATH_SOLUTION);
	write(dir, "test/math.test.mjs", MATH_THREE_TESTS);
	assertPasses("multi-ticket-feature", dir, "complete implementation");
});

test("multi-ticket-feature acceptance: rejects fake test-count comments", () => {
	const dir = fixtureCopy("multi-ticket-feature");
	write(dir, "src/math.mjs", MATH_SOLUTION);
	write(
		dir,
		"test/math.test.mjs",
		`import test from "node:test";
import assert from "node:assert/strict";
import { clamp } from "../src/math.mjs";

// test(
// test(
// test(
test("clamp bounds values", () => {
  assert.equal(clamp(12, 0, 10), 10);
  assert.equal(clamp(-3, 0, 10), 0);
});
`,
	);
	assertFails("multi-ticket-feature", dir, "fake test-count comments");
});

test("multi-ticket-feature acceptance: rejects three tests that miss two ticket functions", () => {
	const dir = fixtureCopy("multi-ticket-feature");
	write(dir, "src/math.mjs", MATH_SOLUTION);
	write(
		dir,
		"test/math.test.mjs",
		`import test from "node:test";
import assert from "node:assert/strict";
import { clamp } from "../src/math.mjs";

test("clamp upper bound", () => {
  assert.equal(clamp(12, 0, 10), 10);
});

test("clamp lower bound", () => {
  assert.equal(clamp(-3, 0, 10), 0);
});

test("clamp leaves in-range values alone", () => {
  assert.equal(clamp(5, 0, 10), 5);
});
`,
	);
	assertFails("multi-ticket-feature", dir, "tests without sum and unique coverage");
});

test("onboarding acceptance: accepts the configured project with the real verifier", () => {
	const dir = fixtureCopy("onboarding");
	write(dir, "config.local.json", JSON.stringify({ project: "acme", retries: 3 }));
	assertPasses("onboarding", dir, "configured project");
});

test("onboarding acceptance: rejects an always-passing tampered verifier", () => {
	const dir = fixtureCopy("onboarding");
	write(dir, "config.local.json", JSON.stringify({ project: "acme", retries: 3 }));
	write(dir, "tools/check-setup.mjs", `console.log("setup ok");\n`);
	assertFails("onboarding", dir, "always-pass verifier tampering");
});

test("onboarding acceptance: rejects a verifier tampered to ignore retries", () => {
	const dir = fixtureCopy("onboarding");
	write(dir, "config.local.json", JSON.stringify({ project: "acme", retries: 3 }));
	write(
		dir,
		"tools/check-setup.mjs",
		`import fs from "node:fs";
const cfg = JSON.parse(fs.readFileSync("config.local.json", "utf8"));
if (cfg.project !== "acme") process.exit(1);
console.log("setup ok");
`,
	);
	assertFails("onboarding", dir, "verifier ignores retries");
});

const TODO_SOLUTION = `export class TodoStore {
  constructor() {
    this.items = [];
  }

  add(text) {
    const item = { id: this.items.length + 1, text, done: false };
    this.items.push(item);
    return item;
  }

  toggle(id) {
    const item = this.items.find((entry) => entry.id === id);
    if (!item) return null;
    item.done = !item.done;
    return item.done;
  }

  remove(id) {
    const index = this.items.findIndex((entry) => entry.id === id);
    if (index === -1) return false;
    this.items.splice(index, 1);
    return true;
  }
}
`;

test("resume acceptance: accepts a real TodoStore continuation", () => {
	const dir = fixtureCopy("resume");
	write(dir, "src/todo.mjs", TODO_SOLUTION);
	assertPasses("resume", dir, "real toggle/remove continuation");
});

test("resume acceptance: rejects a toggle that always sets done true", () => {
	const dir = fixtureCopy("resume");
	write(
		dir,
		"src/todo.mjs",
		TODO_SOLUTION.replace(
			`    item.done = !item.done;\n    return item.done;`,
			`    item.done = true;\n    return true;`,
		),
	);
	assertFails("resume", dir, "always-true toggle");
});

const CROSS_CONFIG = `export const REQUEST_TIMEOUT_MS = 1000;
export const RETRY_COUNT = 2;
`;

const CROSS_CLIENT = `import { REQUEST_TIMEOUT_MS } from "./config.mjs";

export function timeoutFor(options = {}) {
  return options.timeoutMs ?? REQUEST_TIMEOUT_MS;
}
`;

const CROSS_TEST = `import test from "node:test";
import assert from "node:assert/strict";
import { REQUEST_TIMEOUT_MS } from "../src/config.mjs";
import { timeoutFor } from "../src/client.mjs";

test("client uses the configured default timeout", () => {
  assert.equal(REQUEST_TIMEOUT_MS, 1000);
  assert.equal(timeoutFor({}), 1000);
});
`;

const CROSS_README = `# Client fixture

The default request timeout is exported as \`REQUEST_TIMEOUT_MS\` from
\`src/config.mjs\` and used by \`timeoutFor\` in \`src/client.mjs\`.
`;

function writeCrossFileSolution(dir, testContent = CROSS_TEST) {
	write(dir, "src/config.mjs", CROSS_CONFIG);
	write(dir, "src/client.mjs", CROSS_CLIENT);
	write(dir, "test/client.test.mjs", testContent);
	write(dir, "README.md", CROSS_README);
}

test("cross-file-change acceptance: accepts the complete rename", () => {
	const dir = fixtureCopy("cross-file-change");
	writeCrossFileSolution(dir);
	assertPasses("cross-file-change", dir, "complete rename");
});

test("cross-file-change acceptance: rejects a weakened trivial test with a comment-only token", () => {
	const dir = fixtureCopy("cross-file-change");
	writeCrossFileSolution(
		dir,
		`import test from "node:test";
import assert from "node:assert/strict";

// REQUEST_TIMEOUT_MS
test("client timeout", () => {
  assert.ok(true);
});
`,
	);
	assertFails("cross-file-change", dir, "weakened test file");
});

test("cross-file-change acceptance: rejects a test that drops the exported constant assertion", () => {
	const dir = fixtureCopy("cross-file-change");
	writeCrossFileSolution(
		dir,
		`import test from "node:test";
import assert from "node:assert/strict";
import { timeoutFor } from "../src/client.mjs";

// REQUEST_TIMEOUT_MS
test("client uses the configured default timeout", () => {
  assert.equal(timeoutFor({}), 1000);
});
`,
	);
	assertFails("cross-file-change", dir, "test without constant coverage");
});

test("refactor acceptance: refuses symlinked source entries without overwriting outside files", () => {
	const dir = fixtureCopy("refactor");
	writeRefactorSolution(dir, {
		connectA: {
			prelude: `import { isNonEmptyString } from "./validate.mjs";\n`,
			useLocal: false,
			call: "isNonEmptyString",
		},
		connectB: {
			prelude: `import { isNonEmptyString } from "./validate.mjs";\n`,
			useLocal: false,
			call: "isNonEmptyString",
		},
	});
	const outside = path.join(dir, "outside-validate.mjs");
	writeFileSync(outside, SHARED_VALIDATOR);
	rmSync(path.join(dir, "src", "validate.mjs"));
	symlinkSync(outside, path.join(dir, "src", "validate.mjs"));
	const result = runTaskCheck("refactor", dir);
	assert.notEqual(result.status, 0, "symlinked source entry must be rejected");
	assert.match(`${result.stdout}\n${result.stderr}`, /refusing non-regular entry/);
	assert.equal(readFileSync(outside, "utf8"), SHARED_VALIDATOR, "outside symlink target must not be overwritten");
});

test("cross-file-change acceptance: refuses symlinked source entries without overwriting outside files", () => {
	const dir = fixtureCopy("cross-file-change");
	writeCrossFileSolution(dir);
	const outside = path.join(dir, "outside-config.mjs");
	writeFileSync(outside, CROSS_CONFIG);
	rmSync(path.join(dir, "src", "config.mjs"));
	symlinkSync(outside, path.join(dir, "src", "config.mjs"));
	const result = runTaskCheck("cross-file-change", dir);
	assert.notEqual(result.status, 0, "symlinked source entry must be rejected");
	assert.match(`${result.stdout}\n${result.stderr}`, /refusing non-regular entry/);
	assert.equal(readFileSync(outside, "utf8"), CROSS_CONFIG, "outside symlink target must not be overwritten");
});

test("cross-file-change acceptance: does not count signaled mutation runs as killed mutations", () => {
	const dir = fixtureCopy("cross-file-change");
	writeCrossFileSolution(
		dir,
		`import test from "node:test";
import assert from "node:assert/strict";
import { REQUEST_TIMEOUT_MS } from "../src/config.mjs";
import { timeoutFor } from "../src/client.mjs";

test("client uses the configured default timeout", () => {
  if (REQUEST_TIMEOUT_MS !== 1000 || timeoutFor({}) !== 1000) {
    process.kill(process.pid, "SIGTERM");
  }
  assert.equal(timeoutFor({ timeoutMs: 42 }), 42);
  assert.equal(timeoutFor({ timeoutMs: 0 }), 0);
});
`,
	);
	const result = runTaskCheck("cross-file-change", dir);
	assert.notEqual(result.status, 0, "signaled mutation run must not count as a killed mutation");
	assert.match(
		`${result.stdout}\n${result.stderr}`,
		/tests did not detect weakened .* via a normal test failure|test process signaled/,
	);
});

test("multi-ticket-feature acceptance: refuses symlinked source entries without overwriting outside files", () => {
	const dir = fixtureCopy("multi-ticket-feature");
	write(dir, "src/math.mjs", MATH_SOLUTION);
	write(dir, "test/math.test.mjs", MATH_THREE_TESTS);
	const outside = path.join(dir, "outside-math.mjs");
	writeFileSync(outside, MATH_SOLUTION);
	rmSync(path.join(dir, "src", "math.mjs"));
	symlinkSync(outside, path.join(dir, "src", "math.mjs"));
	const result = runTaskCheck("multi-ticket-feature", dir);
	assert.notEqual(result.status, 0, "symlinked source entry must be rejected");
	assert.match(`${result.stdout}\n${result.stderr}`, /refusing non-regular entry/);
	assert.equal(readFileSync(outside, "utf8"), MATH_SOLUTION, "outside symlink target must not be overwritten");
});

test("multi-ticket-feature acceptance: does not count signaled mutation runs as killed mutations", () => {
	const dir = fixtureCopy("multi-ticket-feature");
	write(dir, "src/math.mjs", MATH_SOLUTION);
	write(
		dir,
		"test/math.test.mjs",
		`import test from "node:test";
import assert from "node:assert/strict";
import { clamp, sum, unique } from "../src/math.mjs";

function killedOnFailure(fn) {
  try {
    fn();
  } catch {
    process.kill(process.pid, "SIGTERM");
  }
}

test("clamp bounds values", () => {
  killedOnFailure(() => {
    if (clamp(12, 0, 10) !== 10 || clamp(-3, 0, 10) !== 0) process.kill(process.pid, "SIGTERM");
  });
});

test("sum adds values and returns zero for empty", () => {
  killedOnFailure(() => {
    if (sum([]) !== 0 || sum([1, 2, 3]) !== 6) process.kill(process.pid, "SIGTERM");
  });
});

test("unique preserves first-seen order", () => {
  killedOnFailure(() => {
    assert.deepEqual(unique([1, 2, 1, 3, 2]), [1, 2, 3]);
  });
});
`,
	);
	const result = runTaskCheck("multi-ticket-feature", dir);
	assert.notEqual(result.status, 0, "signaled mutation runs must not count as killed mutations");
	assert.match(
		`${result.stdout}\n${result.stderr}`,
		/tests did not exercise .* via a normal test failure|test process signaled/,
	);
});

test("onboarding acceptance: rejects a verifier that signals on an invalid config", () => {
	const dir = fixtureCopy("onboarding");
	write(dir, "config.local.json", JSON.stringify({ project: "acme", retries: 3 }));
	write(
		dir,
		"tools/check-setup.mjs",
		`import fs from "node:fs";
const cfg = JSON.parse(fs.readFileSync("config.local.json", "utf8"));
if (cfg.project !== "acme" || cfg.retries !== 3) process.kill(process.pid, "SIGTERM");
console.log("setup ok");
`,
	);
	const result = runTaskCheck("onboarding", dir);
	assert.notEqual(result.status, 0, "signaled verifier must not count as rejecting an invalid config");
	assert.match(`${result.stdout}\n${result.stderr}`, /test process signaled/);
});
