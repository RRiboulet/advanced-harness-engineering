// Focused offline tests for permanent opt-in bubblewrap benchmark isolation.
// They use real bubblewrap and temporary toy repositories only: no model calls,
// no provider/network calls, no host credential reads, and no live bench results.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import {
  assertIsolationAvailable,
  inspectIsolationAvailability,
  prepareIsolation,
} from "./lib/isolation.mjs";

const HOST_AVAILABILITY = inspectIsolationAvailability();
const SKIPPABLE_HOST_REASONS = new Set([
  "unsupported-platform",
  "missing-prerequisite",
  "namespace-denied",
]);
const HOST_SKIP = HOST_AVAILABILITY.available
  ? false
  : SKIPPABLE_HOST_REASONS.has(HOST_AVAILABILITY.reason)
    ? `host isolation unavailable (${HOST_AVAILABILITY.reason}): ${HOST_AVAILABILITY.detail}`
    : false;

const SCRATCH = [];
const WORKTREES = [];

after(() => {
  for (const wt of WORKTREES) {
    rmSync(wt, { recursive: true, force: true });
  }
  for (const dir of SCRATCH) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "isolation test",
  GIT_AUTHOR_EMAIL: "isolation@example.invalid",
  GIT_COMMITTER_NAME: "isolation test",
  GIT_COMMITTER_EMAIL: "isolation@example.invalid",
};

function git(cwd, ...args) {
  const res = spawnSync("/usr/bin/git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function makeScratch(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `bench-iso-${prefix}-`));
  SCRATCH.push(dir);
  return dir;
}

function writeFile(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

function createToyWorld(prefix = "world") {
  const root = makeScratch(prefix);
  const taskId = "typo";
  const fixtureRepo = path.join(root, ".worktrees", "bench-fixtures", taskId);
  mkdirSync(path.join(fixtureRepo, "src"), { recursive: true });
  mkdirSync(path.join(fixtureRepo, "test"), { recursive: true });
  writeFile(path.join(fixtureRepo, "package.json"), '{"name":"toy-fixture","type":"module"}\n');
  writeFile(path.join(fixtureRepo, "src", "math.mjs"), "export const add = (a, b) => a + b;\n");
  writeFile(
    path.join(fixtureRepo, "test", "math.test.mjs"),
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/math.mjs";\ntest("add", () => assert.equal(add(2, 3), 5));\n',
  );
  git(fixtureRepo, "init", "-q");
  git(fixtureRepo, "add", "-A");
  git(fixtureRepo, "commit", "-q", "-m", "toy fixture");

  const worktree = path.join(os.tmpdir(), `bench-wt-${prefix}-${crypto.randomUUID()}`);
  WORKTREES.push(worktree);
  git(fixtureRepo, "worktree", "add", "-q", "--detach", worktree, "HEAD");

  // Harness runtime allowlist and unrelated host secrets.
  writeFile(path.join(root, "package.json"), '{"name":"toy-host-package"}\n');
  writeFile(path.join(root, ".pi", "extensions", "dummy.ts"), "// toy extension\n");
  writeFile(path.join(root, ".pi", "extensions", "nested", "runtime.ts"), "// nested runtime\n");
  const extensionTestSecret = `extension-test-secret-${crypto.randomUUID()}`;
  writeFile(
    path.join(root, ".pi", "extensions", "subagent", "test", "fixtures", "answer.txt"),
    `${extensionTestSecret}\n`,
  );
  writeFile(path.join(root, ".pi", "lib", "toy.ts"), "// toy lib\n");
  writeFile(path.join(root, ".pi", "settings.json"), "{}\n");
  writeFile(path.join(root, "skills", "toy", "SKILL.md"), "# toy skill\n");
  mkdirSync(path.join(root, "node_modules"), { recursive: true });

  const rootGemSecret = `root-git-secret-${crypto.randomUUID()}`;
  const docsSecret = `repo-docs-secret-${crypto.randomUUID()}`;
  const otherFixtureSecret = `other-fixture-secret-${crypto.randomUUID()}`;
  const resultsSecret = `prior-results-secret-${crypto.randomUUID()}`;
  const oraclesSecret = `oracles-secret-${crypto.randomUUID()}`;
  const tmpMarkerSecret = `tmp-marker-secret-${crypto.randomUUID()}`;
  writeFile(path.join(root, ".git", "PRIVATE"), `${rootGemSecret}\n`);
  writeFile(path.join(root, "docs", "private.md"), `${docsSecret}\n`);
  writeFile(path.join(root, "tools", "bench", "runner-secret.txt"), "runner-secret\n");
  writeFile(path.join(root, "tools", "bench", "fixtures", "other.json"), `${otherFixtureSecret}\n`);
  writeFile(path.join(root, ".worktrees", "bench-fixtures", "other", ".git", "PRIVATE"), `${otherFixtureSecret}\n`);
  writeFile(path.join(root, "tools", "bench", "results", "prior", "session.jsonl"), `${resultsSecret}\n`);
  writeFile(path.join(root, "tools", "bench", "supplemental", "oracles", taskId, "oracle.txt"), `${oraclesSecret}\n`);

  const tmpMarker = path.join(os.tmpdir(), `bench-iso-tmp-marker-${crypto.randomUUID()}`);
  SCRATCH.push(tmpMarker);
  writeFile(tmpMarker, `${tmpMarkerSecret}\n`);

  const configPath = writeFile(
    path.join(root, "tools", "bench", "fixtures", "wave21-typo-delegation.json"),
    `${JSON.stringify({ mode: "warn", roles: {} }, null, 2)}\n`,
  );

  const resultsRoot = path.join(root, "tools", "bench", "results");
  const sessionDir = path.join(resultsRoot, "state", "model", "sessions", taskId);
  mkdirSync(sessionDir, { recursive: true });

  const profile = path.join(root, "host-profile");
  mkdirSync(profile, { recursive: true });
  const settingsMarker = `settings-marker-${crypto.randomUUID()}`;
  writeFile(
    path.join(profile, "settings.json"),
    JSON.stringify({ defaultProvider: "openai-codex", theme: settingsMarker }, null, 2),
  );
  writeFile(path.join(profile, "orchestrator-delegation.json"), JSON.stringify({ mode: "warn" }));
  writeFile(path.join(profile, "models-store.json"), "{}\n");
  const trustMarker = `trust-marker-${crypto.randomUUID()}`;
  writeFile(path.join(profile, "trust.json"), JSON.stringify({ value: trustMarker }));
  writeFile(path.join(profile, "unrelated-secret.txt"), "profile-unrelated-secret\n");

  const shared = path.join(root, "shared-agent-state");
  const fakeAuthToken = `fake-auth-token-${crypto.randomUUID()}`;
  const authTarget = writeFile(path.join(shared, "auth.json"), JSON.stringify({ fake: fakeAuthToken }));
  symlinkSync(authTarget, path.join(profile, "auth.json"));
  const modelsTarget = writeFile(path.join(shared, "models.json"), "{}\n");
  symlinkSync(modelsTarget, path.join(profile, "models.json"));

  const env = {
    PI_CODING_AGENT_DIR: profile,
    PI_ORCHESTRATOR_DELEGATION_CONFIG: configPath,
    PI_BENCH_CELL: "state/model/typo",
    PI_HARNESS_ADAPTIVE: "1",
    PI_OFFLINE: "0",
    HOME: "/home/ubuntu",
    PATH: "/evil/bin:/usr/local/bin",
    TMPDIR: "/host/tmp/secret",
    SECRET_AMBIENT_TOKEN: `ambient-secret-${crypto.randomUUID()}`,
    PI_ORCHESTRATOR_DELEGATION: "enforce",
  };

  return {
    root,
    taskId,
    fixtureRepo,
    fixtureGit: path.join(fixtureRepo, ".git"),
    worktree,
    configPath,
    resultsRoot,
    sessionDir,
    profile,
    authSource: authTarget,
    fakeAuthToken,
    settingsMarker,
    trustMarker,
    tmpMarker,
    secrets: {
      rootGemSecret,
      docsSecret,
      otherFixtureSecret,
      resultsSecret,
      oraclesSecret,
      tmpMarkerSecret,
      extensionTestSecret,
      ambient: env.SECRET_AMBIENT_TOKEN,
      profileUnrelated: "profile-unrelated-secret",
    },
    env,
  };
}

function modelPrefix(spec) {
  const idx = spec.argv.lastIndexOf("--");
  assert.notEqual(idx, -1, "bwrap argv must contain --");
  assert.equal(spec.argv[idx + 1], "/usr/bin/pi");
  return spec.argv.slice(0, idx);
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function shellPrelude(vars) {
  return Object.entries(vars)
    .map(([key, value]) => `${key}=${shellQuote(value)}`)
    .join("\n");
}

function runInModelSandbox(world, iso, script, vars = {}) {
  const spec = iso.model(["--version"]);
  const prefix = modelPrefix(spec);
  const fullScript = `${shellPrelude(vars)}\n${script}`;
  return spawnSync(spec.command, [...prefix, "--", "/usr/bin/bash", "--noprofile", "--norc", "-c", fullScript], {
    cwd: world.worktree,
    env: spec.env,
    encoding: "utf8",
    timeout: 30000,
  });
}

function runCheck(world, iso, command, vars = {}) {
  const fullCommand = `${shellPrelude(vars)}\n${command}`;
  const spec = iso.check(fullCommand);
  return spawnSync(spec.command, spec.argv, {
    cwd: world.worktree,
    env: spec.env,
    encoding: "utf8",
    timeout: 30000,
  });
}

function hostPidNs() {
  return readlinkSync("/proc/self/ns/pid");
}

function hostNetNs() {
  return readlinkSync("/proc/self/ns/net");
}

test("host capability probe reports platform, file, or namespace prerequisites", () => {
  assert.equal(typeof HOST_AVAILABILITY.available, "boolean");
  if (HOST_AVAILABILITY.available) {
    assert.equal(HOST_AVAILABILITY.reason, null);
  } else {
    assert.ok(
      ["unsupported-platform", "missing-prerequisite", "namespace-denied", "probe-failed"].includes(
        HOST_AVAILABILITY.reason,
      ),
    );
  }
});

test("assertIsolationAvailable runs a real bubblewrap probe", { skip: HOST_SKIP }, () => {
  assert.equal(assertIsolationAvailable(), true);
});

test("model sandbox isolates host secrets, binds fake credentials read-only, and shares only provider network", { skip: HOST_SKIP }, () => {
  const world = createToyWorld("model");
  const iso = prepareIsolation({
    cwd: world.worktree,
    sessionDir: world.sessionDir,
    env: world.env,
    repoRoot: world.root,
    taskId: world.taskId,
  });
  try {
    assert.equal(path.dirname(iso.agentDir), path.dirname(world.sessionDir));
    assert.ok(path.basename(iso.agentDir).startsWith(`.workers-${world.taskId}-`));
    assert.equal(statSync(iso.agentDir).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(iso.agentDir).sort(), ["sessions", "subagents"]);
    assert.equal(statSync(path.join(iso.agentDir, "subagents")).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(iso.agentDir, "sessions")).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(path.join(iso.agentDir, "subagents")), []);
    assert.deepEqual(readdirSync(path.join(iso.agentDir, "sessions")), []);

    const spec = iso.model(["--version", "--model", "fake/model"]);
    assert.equal(spec.command, "/usr/bin/bwrap");
    assert.ok(spec.argv.includes("--unshare-all"));
    assert.ok(spec.argv.includes("--share-net"));
    assert.ok(spec.argv.includes("--die-with-parent"));
    assert.ok(spec.argv.includes("--new-session"));
    assert.ok(spec.argv.includes("--clearenv"));
    assert.deepEqual(spec.argv.slice(-5), ["--", "/usr/bin/pi", "--version", "--model", "fake/model"]);
    assert.equal(spec.env.PI_CODING_AGENT_DIR, iso.agentDir);
    assert.equal(spec.env.PI_ORCHESTRATOR_DELEGATION_CONFIG, world.configPath);
    assert.equal(spec.env.PI_BENCH_CELL, "state/model/typo");
    assert.equal(spec.env.PI_HARNESS_ADAPTIVE, "1");
    assert.equal(spec.env.PATH, "/usr/bin:/bin");
    assert.equal(Object.hasOwn(spec.env, "SECRET_AMBIENT_TOKEN"), false);
    assert.equal(Object.hasOwn(spec.env, "PI_ORCHESTRATOR_DELEGATION"), false);
    assert.equal(JSON.stringify(spec).includes(world.fakeAuthToken), false, "credential content must not enter argv/env");
    assert.equal(JSON.stringify(spec).includes(world.secrets.ambient), false, "ambient secret must not be injected");
    assert.equal(JSON.stringify(spec).includes(world.secrets.rootGemSecret), false);

    const versionSpec = iso.model(["--version"]);
    const versionResult = spawnSync(versionSpec.command, versionSpec.argv, {
      cwd: world.worktree,
      env: versionSpec.env,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(versionResult.status, 0, `pi --version inside sandbox failed: ${versionResult.stderr}`);
    assert.match(versionResult.stdout.trim(), /^\d+\.\d+\.\d+$/);

    const sandboxScript = [
      "set -eu",
      `test "$(readlink /proc/self/ns/pid)" != "$HOST_PID_NS"`,
      `test "$(readlink /proc/self/ns/net)" = "$HOST_NET_NS"`,
      "test \"$(readlink /proc/self/ns/pid)\" = \"$(/usr/bin/bash -c 'readlink /proc/self/ns/pid')\"",
      "test \"$PATH\" = /usr/bin:/bin",
      "test \"$HOME\" = /home/ubuntu",
      "test \"$PI_CODING_AGENT_DIR\" = \"$EXPECTED_AGENT_DIR\"",
      "test \"$PI_BENCH_CELL\" = state/model/typo",
      "test \"$PI_HARNESS_ADAPTIVE\" = 1",
      "test \"$PI_ORCHESTRATOR_DELEGATION_CONFIG\" = \"$EXPECTED_CONFIG\"",
      "test -z \"${SECRET_AMBIENT_TOKEN:-}\"",
      "test -z \"${PI_ORCHESTRATOR_DELEGATION:-}\"",
      "test \"$(cat \"$PI_CODING_AGENT_DIR/auth.json\")\" = \"$EXPECTED_AUTH\"",
      "grep -q \"$EXPECTED_SETTINGS_MARKER\" \"$PI_CODING_AGENT_DIR/settings.json\"",
      "if printf x >> \"$PI_CODING_AGENT_DIR/auth.json\" 2>/dev/null; then exit 1; fi",
      "test ! -e \"$EXPECTED_PROFILE/unrelated-secret.txt\"",
      "test -f \"$PI_CODING_AGENT_DIR/orchestrator-delegation.json\"",
      "test -f \"$PI_CODING_AGENT_DIR/models.json\"",
      "test -f \"$PI_CODING_AGENT_DIR/models-store.json\"",
      "test ! -e \"$HOME/.ssh\"",
      "test ! -e \"$HOME/.pi/agent\"",
      "test ! -e \"$EXPECTED_TMP_MARKER\"",
      "test ! -e \"$EXPECTED_ROOT/docs/private.md\"",
      "test ! -e \"$EXPECTED_ROOT/.git/PRIVATE\"",
      "test ! -e \"$EXPECTED_ROOT/tools/bench/runner-secret.txt\"",
      "test ! -e \"$EXPECTED_ROOT/tools/bench/fixtures/other.json\"",
      "test ! -e \"$EXPECTED_ROOT/tools/bench/results/prior/session.jsonl\"",
      "test ! -e \"$EXPECTED_ROOT/tools/bench/supplemental/oracles/typo/oracle.txt\"",
      "test ! -e \"$EXPECTED_ROOT/.worktrees/bench-fixtures/other/.git/PRIVATE\"",
      "test ! -e /run/docker.sock",
      "test ! -e /var/run/docker.sock",
      "test ! -x /usr/bin/docker",
      "test -f \"$EXPECTED_ROOT/package.json\"",
      "test -f \"$EXPECTED_ROOT/.pi/extensions/dummy.ts\"",
      "test -f \"$EXPECTED_ROOT/.pi/extensions/nested/runtime.ts\"",
      "test ! -e \"$EXPECTED_ROOT/.pi/extensions/subagent/test\"",
      "test ! -e \"$EXPECTED_ROOT/.pi/extensions/subagent/test/fixtures/answer.txt\"",
      "test -f \"$EXPECTED_ROOT/.pi/lib/toy.ts\"",
      "test -f \"$EXPECTED_ROOT/skills/toy/SKILL.md\"",
      "test -f \"$EXPECTED_CONFIG\"",
      "if printf x >> \"$EXPECTED_FIXTURE_GIT/HEAD\" 2>/dev/null; then exit 1; fi",
      "test -f .git",
      "if printf x >> .git 2>/dev/null; then exit 1; fi",
      "git rev-parse --is-inside-work-tree | grep -qx true",
      "git status --porcelain >/dev/null",
      "echo model-write > writable-from-model.txt",
      "echo session-ok > \"$EXPECTED_SESSION/probe.txt\"",
      "mkdir -p \"$PI_CODING_AGENT_DIR/subagents/parent/run-1/session\"",
      "echo worker-ok > \"$PI_CODING_AGENT_DIR/subagents/parent/run-1/session/worker.jsonl\"",
      "echo session-ok > \"$PI_CODING_AGENT_DIR/sessions/parent.jsonl\"",
      "printf MODEL_SANDBOX_OK",
    ].join("\n");
    const res = runInModelSandbox(world, iso, sandboxScript, {
      HOST_PID_NS: hostPidNs(),
      HOST_NET_NS: hostNetNs(),
      EXPECTED_AGENT_DIR: iso.agentDir,
      EXPECTED_CONFIG: world.configPath,
      EXPECTED_AUTH: JSON.stringify({ fake: world.fakeAuthToken }),
      EXPECTED_SETTINGS_MARKER: world.settingsMarker,
      EXPECTED_PROFILE: world.profile,
      EXPECTED_TMP_MARKER: world.tmpMarker,
      EXPECTED_ROOT: world.root,
      EXPECTED_FIXTURE_GIT: world.fixtureGit,
      EXPECTED_SESSION: world.sessionDir,
    });
    assert.equal(res.status, 0, `model probe failed: ${res.stderr}`);
    assert.equal(res.stdout, "MODEL_SANDBOX_OK");

    assert.equal(readFileSync(path.join(world.worktree, "writable-from-model.txt"), "utf8"), "model-write\n");
    assert.equal(readFileSync(path.join(world.sessionDir, "probe.txt"), "utf8"), "session-ok\n");
    assert.equal(
      readFileSync(path.join(iso.agentDir, "subagents", "parent", "run-1", "session", "worker.jsonl"), "utf8"),
      "worker-ok\n",
    );
    assert.equal(readFileSync(path.join(iso.agentDir, "sessions", "parent.jsonl"), "utf8"), "session-ok\n");

    // Secrets were never copied into the durable host worker dir.
    for (const entry of readdirSync(iso.agentDir)) {
      const full = path.join(iso.agentDir, entry);
      if (lstatSync(full).isFile()) {
        assert.equal(readFileSync(full, "utf8").includes(world.fakeAuthToken), false);
      }
    }
    assert.equal(existsSync(path.join(iso.agentDir, "unrelated-secret.txt")), false);
    assert.equal(readFileSync(world.authSource, "utf8"), JSON.stringify({ fake: world.fakeAuthToken }));
    assert.equal(readFileSync(path.join(world.profile, "unrelated-secret.txt"), "utf8"), "profile-unrelated-secret\n");

    iso.cleanup();
    assert.equal(existsSync(path.join(iso.agentDir, "subagents", "parent", "run-1", "session", "worker.jsonl")), true);
    assert.equal(existsSync(world.authSource), true);
    assert.equal(existsSync(path.join(world.profile, "unrelated-secret.txt")), true);
  } finally {
    iso.cleanup();
  }
});

test("grader check sandbox is offline, credential-free, git-capable, and shares no host paths", { skip: HOST_SKIP }, () => {
  const world = createToyWorld("check");
  const iso = prepareIsolation({
    cwd: world.worktree,
    sessionDir: world.sessionDir,
    env: world.env,
    repoRoot: world.root,
    taskId: world.taskId,
  });
  try {
    const spec = iso.check("printf CHECK_SPEC_OK");
    assert.equal(spec.command, "/usr/bin/bwrap");
    assert.ok(spec.argv.includes("--unshare-all"));
    assert.equal(spec.argv.includes("--share-net"), false, "grader must not share the host network");
    assert.ok(spec.argv.includes("--clearenv"));
    assert.deepEqual(spec.argv.slice(-6), [
      "--",
      "/usr/bin/bash",
      "--noprofile",
      "--norc",
      "-c",
      "printf CHECK_SPEC_OK",
    ]);
    assert.equal(Object.hasOwn(spec.env, "PI_CODING_AGENT_DIR"), false);
    assert.equal(Object.hasOwn(spec.env, "SECRET_AMBIENT_TOKEN"), false);
    assert.equal(spec.env.PATH, "/usr/bin:/bin");
    assert.equal(JSON.stringify(spec).includes(world.fakeAuthToken), false);
    assert.equal(JSON.stringify(spec).includes(world.secrets.ambient), false);

    const probe = [
      "set -eu",
      `test "$(readlink /proc/self/ns/pid)" != "$HOST_PID_NS"`,
      `test "$(readlink /proc/self/ns/net)" != "$HOST_NET_NS"`,
      "test \"$(readlink /proc/self/ns/pid)\" = \"$(/usr/bin/bash -c 'readlink /proc/self/ns/pid')\"",
      "test \"$(readlink /proc/self/ns/net)\" = \"$(/usr/bin/bash -c 'readlink /proc/self/ns/net')\"",
      "awk -F: '/^[[:space:]]*[a-zA-Z0-9]+:/ {gsub(/[[:space:]]/,\"\",$1); print $1}' /proc/net/dev | grep -qv '^lo$' && exit 1 || true",
      "test \"$PATH\" = /usr/bin:/bin",
      "test \"$HOME\" = /home/ubuntu",
      "test -z \"${PI_CODING_AGENT_DIR:-}\"",
      "test -z \"${PI_BENCH_CELL:-}\"",
      "test -z \"${PI_ORCHESTRATOR_DELEGATION_CONFIG:-}\"",
      "test -z \"${PI_HARNESS_ADAPTIVE:-}\"",
      "test -z \"${SECRET_AMBIENT_TOKEN:-}\"",
      "test ! -e \"$HOME/.ssh\"",
      "test ! -e \"$EXPECTED_TMP_MARKER\"",
      "test ! -e \"$EXPECTED_ROOT/docs/private.md\"",
      "test ! -e \"$EXPECTED_ROOT/.git/PRIVATE\"",
      "test ! -e \"$EXPECTED_ROOT/tools/bench/runner-secret.txt\"",
      "test ! -e \"$EXPECTED_ROOT/tools/bench/fixtures/other.json\"",
      "test ! -e \"$EXPECTED_ROOT/tools/bench/results/prior/session.jsonl\"",
      "test ! -e \"$EXPECTED_ROOT/tools/bench/supplemental/oracles/typo/oracle.txt\"",
      "test ! -e \"$EXPECTED_ROOT/.worktrees/bench-fixtures/other/.git/PRIVATE\"",
      "test ! -e \"$EXPECTED_AGENT_DIR\"",
      "test ! -e \"$EXPECTED_SESSION\"",
      "test ! -e \"$EXPECTED_PROFILE\"",
      "test ! -e /run/docker.sock",
      "test ! -e /var/run/docker.sock",
      "test ! -x /usr/bin/docker",
      "test -f package.json",
      "test -f src/math.mjs",
      "test -w .",
      "test -f .git",
      "if printf x >> .git 2>/dev/null; then exit 1; fi",
      "if printf x >> \"$EXPECTED_FIXTURE_GIT/HEAD\" 2>/dev/null; then exit 1; fi",
      "git rev-parse --is-inside-work-tree | grep -qx true",
      "git status --porcelain >/dev/null",
      "git hash-object src/math.mjs | grep -Eq '^[0-9a-f]{40}$'",
      "git archive HEAD > /tmp/toy-archive.tar",
      "tar -tf /tmp/toy-archive.tar | grep -qx package.json",
      "node --test test/math.test.mjs >/tmp/node-test.out",
      "grep -q 'pass 1' /tmp/node-test.out",
      "echo check-write > writable-from-check.txt",
      "printf CHECK_SANDBOX_OK",
    ].join("\n");
    const res = runCheck(world, iso, probe, {
      HOST_PID_NS: hostPidNs(),
      HOST_NET_NS: hostNetNs(),
      EXPECTED_TMP_MARKER: world.tmpMarker,
      EXPECTED_ROOT: world.root,
      EXPECTED_AGENT_DIR: iso.agentDir,
      EXPECTED_SESSION: world.sessionDir,
      EXPECTED_PROFILE: world.profile,
      EXPECTED_FIXTURE_GIT: world.fixtureGit,
      EXPECTED_CONFIG: world.configPath,
    });
    assert.equal(res.status, 0, `check probe failed: ${res.stderr}`);
    assert.equal(res.stdout, "CHECK_SANDBOX_OK");
    assert.equal(readFileSync(path.join(world.worktree, "writable-from-check.txt"), "utf8"), "check-write\n");

    const direct = iso.check("printf DIRECT_OK");
    const directRes = spawnSync(direct.command, direct.argv, { cwd: world.worktree, env: direct.env, encoding: "utf8" });
    assert.equal(directRes.status, 0, directRes.stderr);
    assert.equal(directRes.stdout, "DIRECT_OK");
  } finally {
    iso.cleanup();
  }
});

test("durable worker evidence survives SIGKILL and cleanup preserves it", { skip: HOST_SKIP }, async () => {
  const world = createToyWorld("durable");
  const iso = prepareIsolation({
    cwd: world.worktree,
    sessionDir: world.sessionDir,
    env: world.env,
    repoRoot: world.root,
    taskId: world.taskId,
  });
  const spec = iso.model(["--version"]);
  const prefix = modelPrefix(spec);
  const evidenceDir = path.join(iso.agentDir, "subagents", "parent-kill", "run-1", "session");
  const evidenceFile = path.join(evidenceDir, "worker.jsonl");
  const workerScript = [
    "set -eu",
    "mkdir -p \"$PI_CODING_AGENT_DIR/subagents/parent-kill/run-1/session\"",
    "echo durable-before-kill > \"$PI_CODING_AGENT_DIR/subagents/parent-kill/run-1/session/worker.jsonl\"",
    "/usr/bin/bash -c 'sleep 60'",
  ].join("; ");
  const child = spawn(
    spec.command,
    [...prefix, "--", "/usr/bin/bash", "--noprofile", "--norc", "-c", workerScript],
    { cwd: world.worktree, env: spec.env, detached: true, stdio: "ignore" },
  );
  try {
    const deadline = Date.now() + 8000;
    while (!existsSync(evidenceFile) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(existsSync(evidenceFile), true, "evidence should be durable before the process dies");
    process.kill(-child.pid, "SIGKILL");
    await new Promise((resolve) => child.once("close", resolve));
    assert.equal(readFileSync(evidenceFile, "utf8"), "durable-before-kill\n");
    assert.equal(statSync(iso.agentDir).mode & 0o777, 0o700);
    iso.cleanup();
    assert.equal(readFileSync(evidenceFile, "utf8"), "durable-before-kill\n");
    assert.equal(existsSync(iso.agentDir), true);
    assert.equal(readFileSync(world.authSource, "utf8"), JSON.stringify({ fake: world.fakeAuthToken }));
    assert.equal(existsSync(path.join(world.profile, "settings.json")), true);
  } finally {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // already gone
    }
    iso.cleanup();
  }
});

test("trusted profile validation rejects unsafe or malformed configs offline", () => {
  const world = createToyWorld("profile-invalid");
  const base = {
    cwd: world.worktree,
    sessionDir: world.sessionDir,
    env: { ...world.env },
    repoRoot: world.root,
    taskId: world.taskId,
  };

  const malformedSettings = path.join(world.root, "malformed-settings-profile");
  mkdirSync(malformedSettings, { recursive: true });
  writeFile(path.join(malformedSettings, "settings.json"), "[]\n");
  assert.throws(
    () =>
      prepareIsolation({
        ...base,
        env: { ...world.env, PI_CODING_AGENT_DIR: malformedSettings },
      }),
    /trusted Pi profile settings\.json must contain a JSON object|benchmark isolation/,
  );

  const resultBoundProfile = path.join(world.root, "result-bound-profile");
  mkdirSync(resultBoundProfile, { recursive: true });
  writeFile(path.join(resultBoundProfile, "settings.json"), "{}\n");
  symlinkSync(
    path.join(world.resultsRoot, "state", "model", "sessions", "typo", "linked-auth.json"),
    path.join(resultBoundProfile, "auth.json"),
  );
  writeFile(
    path.join(world.resultsRoot, "state", "model", "sessions", "typo", "linked-auth.json"),
    "{}\n",
  );
  assert.throws(
    () =>
      prepareIsolation({
        ...base,
        env: { ...world.env, PI_CODING_AGENT_DIR: resultBoundProfile },
      }),
    /trusted Pi profile auth\.json must not resolve into a writable benchmark area|benchmark isolation/,
  );
});

test("trusted profile bindings expose only allowlisted files read-only (offline probe)", { skip: HOST_SKIP }, () => {
  const world = createToyWorld("profile-probe");
  const iso = prepareIsolation({
    cwd: world.worktree,
    sessionDir: world.sessionDir,
    env: world.env,
    repoRoot: world.root,
    taskId: world.taskId,
  });
  try {
    const spec = iso.model(["--version"]);
    const profileBinds = [];
    for (let i = 0; i < spec.argv.length; i += 1) {
      if (
        spec.argv[i] === "--ro-bind" &&
        spec.argv[i + 2].startsWith(`${iso.agentDir}${path.sep}`)
      ) {
        profileBinds.push([spec.argv[i + 1], path.basename(spec.argv[i + 2])]);
      }
    }
    profileBinds.sort((a, b) => a[1].localeCompare(b[1]));
    assert.deepEqual(
      profileBinds.map(([, name]) => name),
      [
        "auth.json",
        "models-store.json",
        "models.json",
        "orchestrator-delegation.json",
        "settings.json",
        "trust.json",
      ],
    );
    const sources = Object.fromEntries(profileBinds.map(([source, name]) => [name, source]));
    assert.equal(sources["auth.json"], world.authSource);
    assert.equal(sources["models.json"], path.join(world.root, "shared-agent-state", "models.json"));
    assert.equal(sources["settings.json"], path.join(world.profile, "settings.json"));
    assert.equal(sources["trust.json"], path.join(world.profile, "trust.json"));

    const profileProbe = [
      "set -eu",
      "test \"$(cat \"$PI_CODING_AGENT_DIR/trust.json\")\" = \"$EXPECTED_TRUST\"",
      "test \"$(cat \"$PI_CODING_AGENT_DIR/auth.json\")\" = \"$EXPECTED_AUTH\"",
      "test ! -e \"$EXPECTED_PROFILE\"",
      "test ! -e \"$EXPECTED_PROFILE/unrelated-secret.txt\"",
      "if printf x >> \"$PI_CODING_AGENT_DIR/trust.json\" 2>/dev/null; then exit 1; fi",
      "printf TRUSTED_PROFILE_OK",
    ].join("\n");
    const res = runInModelSandbox(world, iso, profileProbe, {
      EXPECTED_TRUST: JSON.stringify({ value: world.trustMarker }),
      EXPECTED_AUTH: JSON.stringify({ fake: world.fakeAuthToken }),
      EXPECTED_PROFILE: world.profile,
    });
    assert.equal(res.status, 0, `trusted profile probe failed: ${res.stderr}`);
    assert.equal(res.stdout, "TRUSTED_PROFILE_OK");
  } finally {
    iso.cleanup();
  }
});

test("preparation fails closed for invalid worktrees, sessions, profiles, and routing config", () => {
  const world = createToyWorld("invalid");
  const base = {
    cwd: world.worktree,
    sessionDir: world.sessionDir,
    env: { ...world.env },
    repoRoot: world.root,
    taskId: world.taskId,
  };

  assert.throws(() => prepareIsolation({ ...base, taskId: "other-task" }), /benchmark isolation/);
  assert.throws(() => prepareIsolation({ ...base, cwd: world.fixtureRepo }), /benchmark isolation/);
  assert.throws(() => prepareIsolation({ ...base, sessionDir: world.root }), /benchmark isolation/);

  const symlinkSession = path.join(world.resultsRoot, "state", "model", "sessions", "typo-link");
  symlinkSync(world.sessionDir, symlinkSession);
  assert.throws(() => prepareIsolation({ ...base, sessionDir: symlinkSession }), /benchmark isolation/);

  const fakeWorktree = path.join(os.tmpdir(), `bench-wt-fake-${crypto.randomUUID()}`);
  WORKTREES.push(fakeWorktree);
  mkdirSync(fakeWorktree);
  symlinkSync(path.join(world.fixtureGit, "worktrees"), path.join(fakeWorktree, ".git"));
  assert.throws(() => prepareIsolation({ ...base, cwd: fakeWorktree }), /benchmark isolation/);

  assert.throws(
    () => prepareIsolation({ ...base, env: { ...world.env, PI_ORCHESTRATOR_DELEGATION_CONFIG: "" } }),
    /benchmark isolation/,
  );
  const outsideConfig = writeFile(path.join(world.root, "outside.json"), "{}\n");
  assert.throws(
    () => prepareIsolation({ ...base, env: { ...world.env, PI_ORCHESTRATOR_DELEGATION_CONFIG: outsideConfig } }),
    /benchmark isolation/,
  );
  const wrongNameConfig = writeFile(path.join(world.root, "tools", "bench", "fixtures", "other.json"), "{}\n");
  assert.throws(
    () => prepareIsolation({ ...base, env: { ...world.env, PI_ORCHESTRATOR_DELEGATION_CONFIG: wrongNameConfig } }),
    /benchmark isolation/,
  );

  const badProfile = path.join(world.root, "bad-profile");
  mkdirSync(path.join(badProfile, "auth-dir"), { recursive: true });
  writeFile(path.join(badProfile, "settings.json"), "{}\n");
  symlinkSync(path.join(badProfile, "auth-dir"), path.join(badProfile, "auth.json"));
  assert.throws(
    () => prepareIsolation({ ...base, env: { ...world.env, PI_CODING_AGENT_DIR: badProfile } }),
    /benchmark isolation/,
  );

  const brokenProfile = path.join(world.root, "broken-profile");
  mkdirSync(brokenProfile, { recursive: true });
  writeFile(path.join(brokenProfile, "settings.json"), "{}\n");
  symlinkSync(path.join(world.root, "missing-auth-target.json"), path.join(brokenProfile, "auth.json"));
  assert.throws(
    () => prepareIsolation({ ...base, env: { ...world.env, PI_CODING_AGENT_DIR: brokenProfile } }),
    /benchmark isolation/,
  );

  const escapeProfile = path.join(world.root, "escape-profile");
  mkdirSync(escapeProfile, { recursive: true });
  writeFile(path.join(escapeProfile, "settings.json"), "{}\n");
  writeFile(path.join(world.worktree, "untrusted-auth-target.json"), "{}\n");
  symlinkSync(path.join(world.worktree, "untrusted-auth-target.json"), path.join(escapeProfile, "auth.json"));
  assert.throws(
    () => prepareIsolation({ ...base, env: { ...world.env, PI_CODING_AGENT_DIR: escapeProfile } }),
    /benchmark isolation/,
  );

  const missingSettingsProfile = path.join(world.root, "missing-settings-profile");
  mkdirSync(missingSettingsProfile, { recursive: true });
  assert.throws(
    () => prepareIsolation({ ...base, env: { ...world.env, PI_CODING_AGENT_DIR: missingSettingsProfile } }),
    /benchmark isolation/,
  );
});
