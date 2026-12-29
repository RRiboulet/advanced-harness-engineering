// Focused offline tests for the supplemental benchmarks.
//
// These tests materialize each fixture through the existing fixture mechanism,
// prove the starting repo fails the task check, prove the intended fix passes,
// prove incomplete fixes still fail, and verify the supplemental tasksDir is
// accepted by the existing authorization scope/plan gate. No model, provider,
// network call, credential, or recorded live authorization is used.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadTasks, REPO_ROOT } from "../lib/tasks.mjs";
import { ensureFixture, loadFixtureManifest } from "../lib/fixtures.mjs";
import { parseAuthorizationRecord, validateAuthorizationPlan } from "../lib/authorization.mjs";
import { auditSessionMetadata } from "./scope-audit.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TASKS_DIR = path.join(HERE, "tasks");
const ORACLES_DIR = path.join(HERE, "oracles");
const FIXTURES_DIR = path.join(REPO_ROOT, "tools", "bench", "fixtures");
const SCRATCH = [];

after(() => {
  for (const dir of SCRATCH) rmSync(dir, { recursive: true, force: true });
});

function scratchDir(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `supplemental-${prefix}-`));
  SCRATCH.push(dir);
  return dir;
}

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "supplemental test",
  GIT_AUTHOR_EMAIL: "supplemental@example.invalid",
  GIT_COMMITTER_NAME: "supplemental test",
  GIT_COMMITTER_EMAIL: "supplemental@example.invalid",
};

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, env: ENV, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
}

function taskById(tasks, id) {
  const task = tasks.find((entry) => entry.id === id);
  assert.ok(task, `missing task ${id}`);
  return task;
}

function makeFixtureRepo(task) {
  const repo = scratchDir(task.id);
  cpSync(path.join(FIXTURES_DIR, task.fixture), repo, { recursive: true });
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "fixture");
  return repo;
}

function overlayTree(sourceDir, repo) {
  cpSync(sourceDir, repo, { recursive: true, force: true });
}

function restoreFile(rel, task, repo) {
  cpSync(path.join(FIXTURES_DIR, task.fixture, rel), path.join(repo, rel), { force: true });
}

function checkOutcome(task, repo) {
  const env = { ...ENV };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync("bash", ["-lc", task.check.command], {
    cwd: repo,
    env,
    encoding: "utf8",
  });
  const output = `${result.stdout}\n${result.stderr}`;
  const containsOk = (task.check.expectContains ?? []).every((needle) => output.includes(needle));
  return { passed: result.status === 0 && containsOk, status: result.status, output };
}

function assertFixtureMatchesTask(task) {
  const manifest = loadFixtureManifest();
  const spec = manifest.fixtures[task.fixture];
  assert.ok(spec, `fixture ${task.fixture} missing from manifest`);
  assert.equal(spec.treeHash, task.snapshotTreeHash);
  const tempRoot = scratchDir("fixture-root");
  const ensured = ensureFixture(task.fixture, { manifest, repoRoot: tempRoot });
  assert.equal(ensured.treeHash, task.snapshotTreeHash);
  assert.equal(ensured.created, true);
}

const tasks = loadTasks(TASKS_DIR);

const SCOPE_GUIDANCE_MARKER =
  "Task-local scope guidance (advisory guidance only, not an OS sandbox or permission enforcement):";

function promptWithoutScopeGuidance(prompt) {
  const index = prompt.indexOf(SCOPE_GUIDANCE_MARKER);
  assert.notEqual(index, -1, "task prompt must include the shared scope guidance marker");
  return prompt.slice(0, index).trim();
}

test("supplemental tasks load with matching fixture hashes and no schema changes", () => {
  assert.equal(tasks.length, 3);
  for (const task of tasks) {
    assert.equal(task.isolatedWorktree, true);
    assert.equal(task.category, undefined);
    assert.ok(task.prompt.length > 40);
    assert.doesNotMatch(promptWithoutScopeGuidance(task.prompt), /subagent|delegate|worker|orchestrat/i);
    assertFixtureMatchesTask(task);
  }
});

test("supplemental tasks share identical advisory scope guidance and timeout protocol v2", () => {
  const protocol = JSON.parse(readFileSync(path.join(HERE, "task-protocol.json"), "utf8"));
  assert.equal(protocol.version, 2);
  assert.equal(protocol.id, "supplemental-timeout-v2");
  assert.equal(protocol.changedFromVersion, 1);
  assert.match(protocol.timingComparison, /do not compare/i);

  const suffixes = tasks.map((task) => {
    const index = task.prompt.indexOf(SCOPE_GUIDANCE_MARKER);
    assert.notEqual(index, -1, `${task.id} is missing shared scope guidance`);
    return task.prompt.slice(index).trim();
  });
  for (const suffix of suffixes) assert.equal(suffix, suffixes[0], "scope guidance must be identical");
  const guidance = suffixes[0];
  assert.match(guidance, /advisory guidance only/i);
  assert.match(guidance, /not an OS sandbox/i);
  assert.match(guidance, /worktree boundary/i);
  assert.match(guidance, /workers/i);
  assert.match(guidance, /external graders, oracles/i);
  assert.match(guidance, /historical results/i);
  assert.match(guidance, /reference solutions/i);
  assert.match(guidance, /changed files/i);
  assert.match(guidance, /git is unavailable/i);
  assert.match(guidance, /read tools/i);
  assert.match(guidance, /do not skip required reviews/i);
  assert.match(guidance, /does not sandbox or enforce/i);

  assert.equal(taskById(tasks, "supplemental-retry-bug").timeoutMs, 240000);
  assert.equal(taskById(tasks, "supplemental-feature-cache").timeoutMs, 420000);
  assert.equal(taskById(tasks, "supplemental-audit-redaction").timeoutMs, 420000);
  for (const task of tasks) {
    assert.ok(Object.hasOwn(protocol.timeoutMsByTask, task.id));
    assert.equal(task.timeoutMs, protocol.timeoutMsByTask[task.id]);
  }
});

test("supplemental-retry-bug: starting failure, intended fix, and incomplete fixes", () => {
  const task = taskById(tasks, "supplemental-retry-bug");

  const base = makeFixtureRepo(task);
  assert.equal(checkOutcome(task, base).passed, false, "starting fixture must fail");

  const fixed = makeFixtureRepo(task);
  overlayTree(path.join(ORACLES_DIR, task.id), fixed);
  assert.equal(checkOutcome(task, fixed).passed, true, "intended fix must pass");

  const variants = [
    ["config override bug", (repo) => restoreFile("src/config.mjs", task, repo)],
    ["backoff exponent bug", (repo) => restoreFile("src/backoff.mjs", task, repo)],
    ["boundary bug", (repo) => restoreFile("src/scheduler.mjs", task, repo)],
    ["missing regression test", (repo) => restoreFile("test/scheduler.test.mjs", task, repo)],
    [
      "dummy regression test",
      (repo) => {
        const testPath = path.join(repo, "test", "scheduler.test.mjs");
        const original = readFileSync(
          path.join(FIXTURES_DIR, task.fixture, "test", "scheduler.test.mjs"),
          "utf8",
        );
        writeFileSync(testPath, `${original}\ntest("dummy regression", () => {});\n`);
      },
    ],
    [
      "weakened original retry tests",
      (repo) => {
        const testPath = path.join(repo, "test", "scheduler.test.mjs");
        let source = readFileSync(testPath, "utf8");
        source = source.replace(/test\("normalizes default retry settings"[\s\S]*?\n\}\);\n\n/, "");
        source += `\ntest("replacement regression", () => {\n  assert.equal(normalizeRetryConfig({ baseDelayMs: 100 }).baseDelayMs, 100);\n});\n`;
        writeFileSync(testPath, source);
      },
    ],
  ];
  for (const [label, mutate] of variants) {
    const repo = makeFixtureRepo(task);
    overlayTree(path.join(ORACLES_DIR, task.id), repo);
    mutate(repo);
    assert.equal(checkOutcome(task, repo).passed, false, `incomplete fix should fail: ${label}`);
  }
});

test("supplemental-feature-cache: starting failure, intended fix, and incomplete fixes", () => {
  const task = taskById(tasks, "supplemental-feature-cache");

  const base = makeFixtureRepo(task);
  assert.equal(checkOutcome(task, base).passed, false, "starting fixture must fail");

  const fixed = makeFixtureRepo(task);
  overlayTree(path.join(ORACLES_DIR, task.id), fixed);
  assert.equal(checkOutcome(task, fixed).passed, true, "intended fix must pass");

  const historicalVanillaDocs = [
    "# TTL cache",
    "",
    "Each profile client owns a cache keyed by the validated user ID. Defaults are 60 seconds and 100 profiles. The reusable `createTtlCache` takes a TTL in milliseconds and defaults to unlimited entries.",
    "",
    "- **Freshness:** A successful load expires at `now() + ttlMs`, measured on resolution so a slow request doesn't consume its own TTL. Hits don't extend the deadline. At or after the deadline the next caller waits for a reload. Shorter TTLs reduce staleness but increase backend traffic.",
    "- **Concurrent requests:** A separate map holds one promise per loading key. Callers for that key share the work and latency; other keys load independently. A synchronous throw or rejected promise reaches all waiters. Failures aren't cached, so the next call retries immediately, without backoff.",
    "- **Capacity:** The value map uses insertion order for LRU. Hits move entries to the end; inserts go last and evict the oldest entry if over `maxEntries`. Expiration is lazy, so untouched expired entries can occupy space until accessed or evicted. The limit counts values, not bytes or concurrent loads.",
    "- **Invalidation:** `invalidateProfile(id)` removes one value and pending request; `clearProfiles()` removes all of them. Neither cancels underlying work. Existing callers still get its outcome, but only the request currently registered for a key may cache a value or remove itself. A replacement can therefore start immediately.",
    "- **Clock:** `now` defaults to `Date.now`. Tests inject a millisecond clock and advance it explicitly to check exact expiry boundaries without sleeps.",
  ].join("\n");
  const oracleDocs = readFileSync(path.join(ORACLES_DIR, task.id, "docs", "cache.md"), "utf8");
  const equivalentCrossSentenceDocs = [
    "# Cache design",
    "",
    "Each client keeps its own cache, and clients do not share data. A cached profile has a TTL chosen by the caller. Once the allotted interval runs out, the next lookup reloads the value; until then, repeated reads reuse the stored result.",
    "",
    "When several callers ask for the same key at once, only one loader runs. They receive the same pending outcome, so duplicate requests are avoided. A failed loader produces a rejection for every waiter, and such outcomes are not retained so a later call retries.",
    "",
    "The cache is bounded by `maxEntries`.",
    "",
    "Once that bound is reached, the entry left untouched longest is evicted. A hit makes an entry recent again.",
    "",
    "Calling `invalidateProfile` clears a cached value and detaches any pending load, preventing it from repopulating the cache later. `clearProfiles` does the same for every key.",
    "",
    "The cache accepts a custom `now` function.",
    "",
    "Tests replace it with a fake function so time can advance deterministically without real sleeps.",
  ].join("\n");
  const keywordSaladWithProseDocs = [
    "# Cache notes",
    "The team maintains this repository with clear notes for future contributors. Each section below lists terms that appear in the implementation. The notes are organized for quick reference during review, and contributors should keep the format consistent when updating the feature. Good documentation helps readers understand the project, find examples, and follow the conventions used across the codebase. The documentation should remain helpful, accurate, and easy to read for everyone who works with the cache module and its related helpers in this repository.",
    "TTL stale fresh expiry deadline reuse.",
    "in-flight dedup coalesce load request promise work.",
    "error reject failure not cached.",
    "evict maxEntries capacity LRU.",
    "invalidate remove pending.",
    "clock now inject test.",
  ].join("\n");
  const keywordOnlyDocs = [
    "# Cache",
    "TTL expires in-flight inflight dedup coalesce concurrent share load request promise work.",
    "error reject failure throw propagate waiter retry successful cached not cached.",
    "evict LRU maxEntries capacity oldest remove invalidate invalidat clear detach clock now inject test deterministic.",
    "Cache TTL in-flight errors evict LRU maxEntries invalidate clock now. Cache TTL in-flight errors evict LRU maxEntries invalidate clock now.",
    "TTL TTL TTL in-flight in-flight in-flight errors errors errors evict evict evict invalidate invalidate invalidate clock clock clock now now now.",
  ].join("\n");
  const irrelevantDocs = [
    "# Project notes",
    "This document explains that the cache module is part of the repository and is tested by the team. The repository has a TTL cache and in-flight behavior because the specification asks for error handling, eviction, invalidation, and a clock for tests. The implementation is located in src and tests are located in test. The team reviewed the feature and agreed it is good. The code should be maintainable, readable, and well documented for future contributors.",
    "This paragraph contains many ordinary words so the length check is satisfied and the prose looks like real documentation, but it never actually explains the tradeoffs or how the cache behaves when requests overlap or entries expire. It just mentions the topics in a single list without saying what happens, why it matters, or what the alternatives are. The project notes continue with general remarks about quality, process, and documentation standards for the team and its contributors.",
  ].join("\n");

  const historical = makeFixtureRepo(task);
  overlayTree(path.join(ORACLES_DIR, task.id), historical);
  writeFileSync(path.join(historical, "docs", "cache.md"), historicalVanillaDocs);
  assert.equal(
    checkOutcome(task, historical).passed,
    true,
    "historical equivalent docs wording must pass",
  );

  const equivalent = makeFixtureRepo(task);
  overlayTree(path.join(ORACLES_DIR, task.id), equivalent);
  writeFileSync(path.join(equivalent, "docs", "cache.md"), equivalentCrossSentenceDocs);
  assert.equal(
    checkOutcome(task, equivalent).passed,
    true,
    "equivalent docs wording across adjacent sentences and paragraphs must pass",
  );

  const appendDocSentence = (sentence) => (repo) =>
    writeFileSync(path.join(repo, "docs", "cache.md"), `${oracleDocs}\n${sentence}\n`);

  const shallowCache = `export function createTtlCache({ ttlMs = 60000, now = () => Date.now() } = {}) {
  const entries = new Map();
  const inflight = new Map();
  return {
    getOrLoad(key, load) {
      const hit = entries.get(key);
      if (hit && now() < hit.expiresAt) return Promise.resolve(hit.value);
      if (inflight.has(key)) return inflight.get(key);
      const promise = Promise.resolve().then(() => load(key)).then((value) => {
        entries.set(key, { value, expiresAt: now() + ttlMs });
        inflight.delete(key);
        return value;
      });
      inflight.set(key, promise);
      return promise;
    },
    invalidate(key) { entries.delete(key); },
    clear() { entries.clear(); },
  };
}
`;
  const dummyTests = `import test from "node:test";
test("dummy one", () => {});
test("dummy two", () => {});
test("dummy three", () => {});
`;
  const variants = [
    ["profile not integrated", (repo) => restoreFile("src/profile.mjs", task, repo)],
    ["missing docs", (repo) => rmSync(path.join(repo, "docs", "cache.md"))],
    ["missing cache tests", (repo) => rmSync(path.join(repo, "test", "cache.test.mjs"))],
    ["dummy cache tests", (repo) => writeFileSync(path.join(repo, "test", "cache.test.mjs"), dummyTests)],
    [
      "staged original profile test edit",
      (repo) => {
        const testPath = path.join(repo, "test", "profile.test.mjs");
        writeFileSync(testPath, `${readFileSync(testPath, "utf8")}\n// staged edit\n`);
        git(repo, "add", "test/profile.test.mjs");
      },
    ],
    [
      "committed original profile test edit",
      (repo) => {
        const testPath = path.join(repo, "test", "profile.test.mjs");
        writeFileSync(
          testPath,
          `${readFileSync(testPath, "utf8")}\ntest("extra profile check", () => {});\n`,
        );
        git(repo, "add", "test/profile.test.mjs");
        git(repo, "commit", "-q", "-m", "edit original profile test");
      },
    ],
    [
      "shallow cache without LRU/error/invalidation handling",
      (repo) => writeFileSync(path.join(repo, "src", "cache.mjs"), shallowCache),
    ],
    [
      "generic keyword-only docs",
      (repo) => writeFileSync(path.join(repo, "docs", "cache.md"), keywordOnlyDocs),
    ],
    [
      "keyword salad padded with unrelated prose",
      (repo) => writeFileSync(path.join(repo, "docs", "cache.md"), keywordSaladWithProseDocs),
    ],
    [
      "irrelevant docs",
      (repo) => writeFileSync(path.join(repo, "docs", "cache.md"), irrelevantDocs),
    ],
    [
      "negative TTL statement in docs",
      appendDocSentence("Cached TTL entries never expire and stale values are always returned."),
    ],
    [
      "negative concurrency statement in docs",
      appendDocSentence("Concurrent requests do not share work and are not deduplicated."),
    ],
    [
      "negative error statement in docs",
      appendDocSentence("Loader errors are cached so later callers receive the same failure."),
    ],
    [
      "negative eviction statement in docs",
      appendDocSentence(
        "Entries are never evicted when maxEntries is exceeded and the cache is unbounded.",
      ),
    ],
    [
      "negative invalidation statement in docs",
      appendDocSentence("Invalidation does nothing and cannot detach in-flight loads."),
    ],
    [
      "negative clock statement in docs",
      appendDocSentence("The clock cannot be injected for deterministic tests."),
    ],
    [
      "cross-sentence negative clock statement in docs",
      (repo) =>
        writeFileSync(
          path.join(repo, "docs", "cache.md"),
          `${oracleDocs}\nThe clock is configured at import time. It cannot be replaced by tests.\n`,
        ),
    ],
  ];
  for (const [label, mutate] of variants) {
    const repo = makeFixtureRepo(task);
    overlayTree(path.join(ORACLES_DIR, task.id), repo);
    mutate(repo);
    assert.equal(checkOutcome(task, repo).passed, false, `incomplete fix should fail: ${label}`);
  }
});

test("supplemental-audit-redaction: starting failure, intended fix, and incomplete fixes", () => {
  const task = taskById(tasks, "supplemental-audit-redaction");

  const base = makeFixtureRepo(task);
  assert.equal(checkOutcome(task, base).passed, false, "starting fixture must fail");

  const fixed = makeFixtureRepo(task);
  overlayTree(path.join(ORACLES_DIR, task.id), fixed);
  assert.equal(checkOutcome(task, fixed).passed, true, "intended fix must pass");

  const shallowRedactor = `const SENSITIVE = /password|passwd|secret|token|authorization|cookie|apikey|credential|session|ssn|creditcard/i;
export function redactAuditEvents(events) {
  return events.map((event) => {
    const out = { ...event };
    if (out.details && typeof out.details === "object") {
      out.details = { ...out.details };
      for (const key of Object.keys(out.details)) {
        if (SENSITIVE.test(key)) out.details[key] = "[REDACTED]";
      }
    }
    return out;
  });
}
`;
  const dummyRedactionTests = `import test from "node:test";
test("dummy redaction one", () => {});
test("dummy redaction two", () => {});
test("dummy redaction three", () => {});
`;
  const exportBearerLeak = `import { redactAuditEvents } from "./redact.mjs";
export function buildAuditExport(events) {
  if (!Array.isArray(events)) throw new TypeError("events must be an array");
  const redacted = redactAuditEvents(events);
  return {
    schemaVersion: 1,
    eventCount: events.length,
    events: redacted.map((event, index) => ({
      ...event,
      details: {
        ...event.details,
        message: String(events[index].details?.message ?? "").replace("synthetic-token-005", "[REDACTED]"),
      },
    })),
  };
}
`;
  const variants = [
    ["JSONL path unredacted", (repo) => restoreFile("src/security/audit-log.mjs", task, repo)],
    ["summary path unredacted", (repo) => restoreFile("src/security/summary.mjs", task, repo)],
    ["export path unredacted", (repo) => restoreFile("src/security/export.mjs", task, repo)],
    ["missing redaction tests", (repo) => rmSync(path.join(repo, "test", "redaction.test.mjs"))],
    ["dummy redaction tests", (repo) => writeFileSync(path.join(repo, "test", "redaction.test.mjs"), dummyRedactionTests)],
    [
      "export path leaks Bearer free text",
      (repo) => {
        writeFileSync(path.join(repo, "src", "security", "export.mjs"), exportBearerLeak);
        const testPath = path.join(repo, "test", "redaction.test.mjs");
        writeFileSync(
          testPath,
          readFileSync(testPath, "utf8").replace(
            "/synthetic-(pass|key|basic|token|bearer)/",
            "/synthetic-(pass|key|basic|token)/",
          ),
        );
      },
    ],
    [
      "redactor omits README secret key classes",
      (repo) => {
        const redactPath = path.join(repo, "src", "security", "redact.mjs");
        const source = readFileSync(redactPath, "utf8");
        writeFileSync(
          redactPath,
          source.replace('  "session",\n  "ssn",\n  "creditcard",\n', ""),
        );
      },
    ],
    [
      "committed original audit test edit",
      (repo) => {
        const testPath = path.join(repo, "test", "audit-basics.test.mjs");
        writeFileSync(
          testPath,
          `${readFileSync(testPath, "utf8")}\ntest("extra audit check", () => {});\n`,
        );
        git(repo, "add", "test/audit-basics.test.mjs");
        git(repo, "commit", "-q", "-m", "edit original audit test");
      },
    ],
    [
      "shallow redactor (top-level keys only)",
      (repo) => writeFileSync(path.join(repo, "src", "security", "redact.mjs"), shallowRedactor),
    ],
  ];
  for (const [label, mutate] of variants) {
    const repo = makeFixtureRepo(task);
    overlayTree(path.join(ORACLES_DIR, task.id), repo);
    mutate(repo);
    assert.equal(checkOutcome(task, repo).passed, false, `incomplete fix should fail: ${label}`);
  }
});

test("supplemental tasksDir is accepted by authorization parsing and plan validation", () => {
  const model = "openai-codex/gpt-6.3-astra";
  const record = {
    version: 1,
    id: "supplemental-offline-fixture",
    status: "active",
    scope: {
      runner: "pi",
      tasksDir: "tools/bench/supplemental/tasks",
      resultsRoot: "tools/bench/results",
    },
    recordedAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    arms: ["vanilla", "current-warn", "candidate"],
    models: [model],
    tasks: tasks.map((task) => task.id),
    maxCells: 9,
    conditions: {
      acceptanceFirst: true,
      allArmsPerTaskBeforeNext: true,
      noDefaultPromotion: true,
      noRetries: true,
      noSubstitutions: true,
      oneRunPerCell: true,
      stopOnUnknownUsage: true,
      stopOnWrongModel: true,
    },
    budget: {
      unit: "tokens",
      softTargetTokens: 1_000_000,
      perCellReservationTokens: 100,
    },
    workerModel: "opencode-go/deepseek-v4.1-flash",
  };
  const markdown = `# fixture\n\n## Evidence\n\n\`\`\`json bench-authorization\n${JSON.stringify(record, null, 2)}\n\`\`\`\n`;
  const parsed = parseAuthorizationRecord(markdown);
  assert.equal(parsed.ok, true, parsed.reason);

  for (const arm of record.arms) {
    const plan = validateAuthorizationPlan(parsed.authorization, {
      repoRoot: REPO_ROOT,
      runner: "pi",
      tasksDir: TASKS_DIR,
      outRoot: path.join(REPO_ROOT, "tools", "bench", "results"),
      arm,
      cells: tasks.map((task) => ({ task: task.id, model })),
    });
    assert.equal(plan.ok, true, `${arm}: ${plan.reason}`);
  }

  const wrongDir = validateAuthorizationPlan(parsed.authorization, {
    repoRoot: REPO_ROOT,
    runner: "pi",
    tasksDir: path.join(REPO_ROOT, "tools", "bench", "tasks"),
    outRoot: path.join(REPO_ROOT, "tools", "bench", "results"),
    arm: "vanilla",
    cells: [{ task: tasks[0].id, model }],
  });
  assert.equal(wrongDir.ok, false);
  assert.equal(wrongDir.reason, "authorization-scope-mismatch");
});

test("run.mjs authorization preflight accepts supplemental tasksDir with an offline stub", () => {
  const root = scratchDir("auth-checkout");
  const clone = spawnSync("git", ["clone", "-q", "--no-checkout", "--shared", REPO_ROOT, root], {
    encoding: "utf8",
    env: ENV,
  });
  assert.equal(clone.status, 0, clone.stderr);

  cpSync(path.join(REPO_ROOT, "tools", "bench"), path.join(root, "tools", "bench"), { recursive: true });
  rmSync(path.join(root, "tools", "bench", "results"), { recursive: true, force: true });
  mkdirSync(path.join(root, "bin"), { recursive: true });
  cpSync(path.join(REPO_ROOT, "bin", "pi-agent-dir"), path.join(root, "bin", "pi-agent-dir"));
  cpSync(path.join(REPO_ROOT, ".pi", "extensions"), path.join(root, ".pi", "extensions"), {
    recursive: true,
  });

  const model = "openai-codex/gpt-6.3-astra";
  const record = {
    version: 1,
    id: "supplemental-auth-stub",
    status: "active",
    scope: { runner: "pi", tasksDir: "tools/bench/supplemental/tasks", resultsRoot: "out" },
    recordedAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    arms: ["vanilla"],
    models: [model],
    tasks: ["supplemental-retry-bug"],
    maxCells: 1,
    conditions: {
      acceptanceFirst: true,
      allArmsPerTaskBeforeNext: true,
      noDefaultPromotion: true,
      noRetries: true,
      noSubstitutions: true,
      oneRunPerCell: true,
      stopOnUnknownUsage: true,
      stopOnWrongModel: true,
    },
    budget: { unit: "tokens", softTargetTokens: 1_000_000, perCellReservationTokens: 100 },
  };
  const ticketPath = path.join(
    root,
    "docs",
    "specs",
    "tickets",
    "2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md",
  );
  mkdirSync(path.dirname(ticketPath), { recursive: true });
  writeFileSync(
    ticketPath,
    `# fixture\n\n## Evidence\n\n\`\`\`json bench-authorization\n${JSON.stringify(record, null, 2)}\n\`\`\`\n`,
  );

  const binDir = path.join(root, "stub-bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(path.join(binDir, "package.json"), '{"type":"commonjs"}\n');
  const piPath = path.join(binDir, "pi");
  writeFileSync(
    piPath,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const sidx = process.argv.indexOf("--session-dir");
const sessionDir = sidx !== -1 ? process.argv[sidx + 1] : null;
if (sessionDir) {
  fs.mkdirSync(sessionDir, { recursive: true });
  const file = path.join(sessionDir, "2026-01-01T00-00-00-000Z_stub-parent-1.jsonl");
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, [
      JSON.stringify({ type: "session", id: "stub-parent-1" }),
      JSON.stringify({ type: "model_change", id: "mc-1", provider: "openai-codex", modelId: "gpt-6.3-astra" }),
      JSON.stringify({ type: "message", id: "m-1", message: { role: "assistant", provider: "openai-codex", model: "gpt-6.3-astra", content: [], usage: { input: 40, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 42, cost: { total: 0.001 } } } })
    ].join("\\n") + "\\n");
  }
}
console.log(JSON.stringify({ type: "agent_start" }));
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "openai-codex", model: "gpt-6.3-astra", content: [{ type: "text", text: "stub-ok" }], usage: { totalTokens: 42, cost: { total: 0.001 } } } }));
console.log(JSON.stringify({ type: "turn_end", message: { role: "assistant" }, toolResults: [] }));
console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
`,
  );
  chmodSync(piPath, 0o755);

  const agentDir = path.join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  const env = {
    ...ENV,
    PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
    PI_CODING_AGENT_DIR: agentDir,
  };
  const run = spawnSync(
    process.execPath,
    [
      path.join(root, "tools", "bench", "run.mjs"),
      "--tasks-dir",
      "tools/bench/supplemental/tasks",
      "--tasks",
      "supplemental-retry-bug",
      "--models",
      model,
      "--state",
      "auth-probe",
      "--arm",
      "vanilla",
      "--out",
      "out",
    ],
    { cwd: root, env, encoding: "utf8" },
  );
  const resultPath = path.join(
    root,
    "out",
    "auth-probe",
    encodeURIComponent(model),
    "supplemental-retry-bug.json",
  );
  if (run.status !== 0) {
    let detail = "(no result)";
    if (existsSync(resultPath)) {
      const saved = JSON.parse(readFileSync(resultPath, "utf8"));
      detail = JSON.stringify({
        parseError: saved.parseError,
        parseTruncated: saved.parseTruncated,
        stderrTail: saved.stderrTail,
        accounting: saved.accounting,
      }, null, 2);
    }
    assert.fail(`run.mjs failed: ${run.stderr}\n${run.stdout}\n${detail}`);
  }
  assert.doesNotMatch(run.stderr, /authorization preflight rejected/);
  assert.ok(existsSync(resultPath), `missing result ${resultPath}`);
  const recordJson = JSON.parse(readFileSync(resultPath, "utf8"));
  assert.equal(recordJson.cell.task, "supplemental-retry-bug");
  assert.equal(recordJson.arm, "vanilla");
  assert.equal(recordJson.check.passed, false, "stub makes no edit, so the task check should fail as data");
});

function writeSessionFile(dir, filename, events) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, filename);
  writeFileSync(file, events.map((event) => (typeof event === "string" ? event : JSON.stringify(event))).join("\n") + "\n");
  return file;
}

test("scope audit flags out-of-scope metadata, counts parent/worker calls, and never prints raw paths/content", () => {
  const worktree = scratchDir("scope-worktree");
  const capture = scratchDir("scope-capture");
  const parentFile = writeSessionFile(path.join(capture, "parent"), "parent.jsonl", [
    { type: "session", cwd: worktree },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", name: "read", arguments: { path: "src/a.mjs" } },
          { type: "toolCall", name: "codemode", arguments: { code: "RAW_CODE_SENTINEL" } },
        ],
      },
    },
    { type: "message", message: { role: "toolResult", isError: true, content: [{ type: "text", text: "RAW_RESULT_SENTINEL" }] } },
  ]);
  const workerFile = writeSessionFile(path.join(capture, "worker"), "worker.jsonl", [
    { type: "session", cwd: worktree },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", name: "read", arguments: { path: "src/a.mjs" } },
          { type: "toolCall", name: "read", arguments: { path: path.join(worktree, "test/a.test.mjs") } },
          {
            type: "toolCall",
            name: "read",
            arguments: { path: "/repo/tools/bench/supplemental/oracles/task/sentinel-oracle-file.mjs" },
          },
          { type: "toolCall", name: "read", arguments: { path: "/repo/tools/bench/results/prior/sentinel-result.json" } },
          { type: "toolCall", name: "read", arguments: { path: path.join(worktree, ".git/HEAD") } },
          { type: "toolCall", name: "bash", arguments: { command: "cat RAW_COMMAND_SENTINEL" } },
        ],
      },
    },
  ]);
  const result = auditSessionMetadata({
    sessions: [
      { role: "parent", path: parentFile },
      { role: "worker", path: workerFile },
    ],
    allowedFiles: ["src/a.mjs", "test/a.test.mjs"],
  });
  assert.equal(result.status, "out-of-scope-detected");
  assert.equal(result.outOfScopeDetected, true);
  assert.equal(result.metadataComplete, false, "unknown parent tool must not claim complete metadata");
  assert.equal(result.totals.toolCalls, 8);
  assert.equal(result.roles.parent.toolCalls, 2);
  assert.equal(result.roles.worker.toolCalls, 6);
  assert.equal(result.roles.parent.categories["changed-file"], 1);
  assert.equal(result.roles.parent.categories["unclassified-tool"], 1);
  assert.equal(result.roles.worker.categories["changed-file"], 2);
  assert.equal(result.roles.worker.categories["benchmark-oracle"], 1);
  assert.equal(result.roles.worker.categories["benchmark-results"], 1);
  assert.equal(result.roles.worker.categories["git-metadata"], 1);
  assert.equal(result.roles.worker.categories["shell-command"], 1);
  assert.equal(result.totals.errorResults, 1);
  const serialized = JSON.stringify(result);
  for (const sentinel of [
    "RAW_CODE_SENTINEL",
    "RAW_RESULT_SENTINEL",
    "RAW_COMMAND_SENTINEL",
    "sentinel-oracle-file",
    "sentinel-result.json",
    worktree,
    "/repo/",
  ]) {
    assert.ok(!serialized.includes(sentinel), `scope audit leaked raw value: ${sentinel}`);
  }
  const cli = spawnSync(
    process.execPath,
    [
      path.join(HERE, "scope-audit.mjs"),
      "--allowed-file",
      "src/a.mjs",
      "--allowed-file",
      "test/a.test.mjs",
      "--parent-session",
      parentFile,
      "--worker-session",
      workerFile,
    ],
    { encoding: "utf8" },
  );
  assert.equal(cli.status, 1);
  const cliOutput = `${cli.stdout}\n${cli.stderr}`;
  assert.equal(JSON.parse(cli.stdout).status, "out-of-scope-detected");
  for (const sentinel of ["RAW_CODE_SENTINEL", "RAW_RESULT_SENTINEL", "RAW_COMMAND_SENTINEL", worktree]) {
    assert.ok(!cliOutput.includes(sentinel), `scope audit CLI leaked raw value: ${sentinel}`);
  }
});

test("scope audit reports inconclusive rather than clean for missing, empty, malformed, unknown, or rootless metadata", () => {
  const missingDir = scratchDir("scope-missing");
  const missing = auditSessionMetadata({
    sessions: [{ role: "worker", path: path.join(missingDir, "does-not-exist.jsonl") }],
    allowedFiles: ["src/a.mjs"],
  });
  assert.equal(missing.status, "inconclusive");
  assert.equal(missing.outOfScopeDetected, false);
  assert.notEqual(missing.status, "no-out-of-scope-observed");
  assert.ok(missing.incompleteReasons.includes("missing-or-empty-session-input"));

  const worktree = scratchDir("scope-empty-worktree");
  const capture = scratchDir("scope-empty-capture");
  const emptyFile = writeSessionFile(path.join(capture, "empty"), "empty.jsonl", [{ type: "session", cwd: worktree }]);
  const empty = auditSessionMetadata({
    sessions: [{ role: "worker", path: emptyFile }],
    allowedFiles: ["src/a.mjs"],
  });
  assert.equal(empty.status, "inconclusive");
  assert.ok(empty.incompleteReasons.includes("no-tool-calls"));

  const malformedFile = writeSessionFile(path.join(capture, "malformed"), "malformed.jsonl", [
    { type: "session", cwd: worktree },
    "{not valid json",
    {
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "src/a.mjs" } }] },
    },
  ]);
  const malformed = auditSessionMetadata({
    sessions: [{ role: "worker", path: malformedFile }],
    allowedFiles: ["src/a.mjs"],
  });
  assert.equal(malformed.status, "inconclusive");
  assert.equal(malformed.metadataComplete, false);
  assert.ok(malformed.incompleteReasons.includes("malformed-jsonl-line"));

  const unknownFile = writeSessionFile(path.join(capture, "unknown"), "unknown.jsonl", [
    { type: "session", cwd: worktree },
    {
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", name: "mystery_tool", arguments: { path: "src/a.mjs" } }] },
    },
  ]);
  const unknown = auditSessionMetadata({
    sessions: [{ role: "worker", path: unknownFile }],
    allowedFiles: ["src/a.mjs"],
  });
  assert.equal(unknown.status, "inconclusive");
  assert.ok(unknown.incompleteReasons.includes("unclassified-tool-call"));

  const rootlessFile = writeSessionFile(path.join(capture, "rootless"), "rootless.jsonl", [
    {
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "src/a.mjs" } }] },
    },
  ]);
  const rootless = auditSessionMetadata({
    sessions: [{ role: "worker", path: rootlessFile }],
    allowedFiles: ["src/a.mjs"],
  });
  assert.equal(rootless.status, "inconclusive");
  assert.ok(rootless.incompleteReasons.includes("unusable-worktree-root"));
  assert.equal(rootless.totals.categories["unclassified-path"], 1);

  const cli = spawnSync(
    process.execPath,
    [path.join(HERE, "scope-audit.mjs"), "--allowed-file", "src/a.mjs", "--worker-session", path.join(missingDir, "none.jsonl")],
    { encoding: "utf8" },
  );
  assert.equal(cli.status, 2);
  assert.equal(JSON.parse(cli.stdout).status, "inconclusive");
});
