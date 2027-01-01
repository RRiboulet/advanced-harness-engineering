// Focused offline tests for the opt-in skills-only arm foundations.
//
// Synthetic pinned allowlist only: no live model/provider/network calls, no
// credentials, no real allowlist activation, no ledger or result writes. The
// sandbox probes use real bubblewrap and a disposable toy repository.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import {
  SKILLS_ONLY_ARM,
  SKILLS_ONLY_LIVE_STATUS,
  SKILLS_ONLY_MANIFEST_FILENAME,
  SKILLS_ONLY_SANDBOX_ROOT,
  assertSkillsOnlyLiveActivationAllowed,
  buildSkillsOnlyEvidence,
  computeSkillContentDigest,
  loadFrozenSkillsManifest,
  readSkillsOnlyEvidence,
  sameSkillsOnlyProtocol,
  validateSkillsOnlyArmSelection,
  verifyMatchedVanillaSkillsOnlyPair,
} from "./lib/skills-only.mjs";
import { getRunner } from "./lib/runners.mjs";
import { inspectIsolationAvailability, prepareIsolation } from "./lib/isolation.mjs";
import {
  authorizationCellKey,
  parseAuthorizationRecord,
  validateAuthorizationPlan,
} from "./lib/authorization.mjs";
import { createEvidenceEnvelope, readEvidenceEnvelope } from "./lib/evidence-envelope.mjs";

const SCRATCH = [];
const WORKTREES = [];
const SENTINEL = "SENTINEL_SKILL_BODY_7f3c9a1d4e2b6c80";
const PATH_SENTINEL = `sensitive-source-name-${crypto.randomUUID()}`;
const HOST_AVAILABILITY = inspectIsolationAvailability();
const SKIPPABLE_HOST_REASONS = new Set(["unsupported-platform", "missing-prerequisite", "namespace-denied"]);
const HOST_SKIP = HOST_AVAILABILITY.available
  ? false
  : SKIPPABLE_HOST_REASONS.has(HOST_AVAILABILITY.reason)
    ? `host isolation unavailable (${HOST_AVAILABILITY.reason}): ${HOST_AVAILABILITY.detail}`
    : false;

function forceWritable(dir) {
  if (!existsSync(dir)) return;
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    try {
      chmodSync(dir, 0o755);
    } catch {
      // ignore
    }
    for (const name of readdirSync(dir)) forceWritable(path.join(dir, name));
  } else {
    try {
      chmodSync(dir, 0o644);
    } catch {
      // ignore
    }
  }
}

after(() => {
  for (const wt of WORKTREES) {
    forceWritable(wt);
    rmSync(wt, { recursive: true, force: true });
  }
  for (const dir of SCRATCH) {
    forceWritable(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

function scratchDir(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `bench-skills-only-${prefix}-`));
  SCRATCH.push(dir);
  return dir;
}

function writeFile(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

function makeSkillSource({
  id = "synthetic-skills-v1",
  skills = [
    {
      id: "fixture-allowed",
      body: `---\nname: fixture-allowed\ndescription: Synthetic allowed skill for offline tests.\n---\n# Fixture allowed\n\n${SENTINEL}\n`,
    },
  ],
  kind = "synthetic",
  overrideDigest = null,
  includeUnlistedDir = false,
  writable = false,
  dirPrefix = "source",
} = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), `bench-skills-only-${dirPrefix}-${PATH_SENTINEL}-`));
  SCRATCH.push(root);
  const manifestSkills = [];
  for (const skill of skills) {
    const dir = path.join(root, skill.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "SKILL.md"), skill.body);
    if (skill.extraFiles) {
      for (const [rel, content] of Object.entries(skill.extraFiles)) {
        writeFile(path.join(dir, rel), content);
      }
    }
    const digest = overrideDigest ?? computeSkillContentDigest(dir).digest;
    manifestSkills.push({ id: skill.id, digest });
  }
  if (includeUnlistedDir) {
    writeFile(path.join(root, "unlisted-skill", "SKILL.md"), `# unlisted\n\n${SENTINEL}\n`);
  }
  const manifest = { version: 1, id, kind, skills: manifestSkills };
  writeFileSync(path.join(root, SKILLS_ONLY_MANIFEST_FILENAME), `${JSON.stringify(manifest, null, 2)}\n`);
  if (!writable) {
    const lock = (dir) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          lock(full);
          chmodSync(full, 0o555);
        } else {
          chmodSync(full, 0o444);
        }
      }
      chmodSync(dir, 0o555);
    };
    lock(root);
  }
  return root;
}

function makeToyWorld({ projectOverride = false } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "bench-skills-only-world-"));
  SCRATCH.push(root);
  const taskId = "typo";
  const fixtureRepo = path.join(root, ".worktrees", "bench-fixtures", taskId);
  mkdirSync(path.join(fixtureRepo, "src"), { recursive: true });
  writeFile(
    path.join(fixtureRepo, "package.json"),
    '{"name":"toy-fixture","type":"module","scripts":{"test":"node --test"}}\n',
  );
  writeFile(path.join(fixtureRepo, "src", "math.mjs"), "export const add = (a, b) => a + b;\n");
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "skills-only test",
    GIT_AUTHOR_EMAIL: "skills-only@example.invalid",
    GIT_COMMITTER_NAME: "skills-only test",
    GIT_COMMITTER_EMAIL: "skills-only@example.invalid",
  };
  for (const args of [
    ["init", "-q"],
    ["add", "-A"],
    ["commit", "-q", "-m", "toy fixture"],
  ]) {
    const res = spawnSync("git", args, { cwd: fixtureRepo, env: gitEnv, encoding: "utf8" });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  }
  const worktree = path.join(os.tmpdir(), `bench-wt-${crypto.randomUUID()}`);
  WORKTREES.push(worktree);
  const addWt = spawnSync(
    "git",
    ["worktree", "add", "-q", "--detach", worktree, "HEAD"],
    { cwd: fixtureRepo, env: gitEnv, encoding: "utf8" },
  );
  assert.equal(addWt.status, 0, addWt.stderr);

  // Host repo surfaces that restricted arms must not expose.
  writeFile(path.join(root, "package.json"), '{"name":"toy-host-package"}\n');
  writeFile(path.join(root, ".pi", "extensions", "worker.ts"), "// host extension sentinel\n");
  writeFile(path.join(root, ".pi", "settings.json"), "{}\n");
  writeFile(path.join(root, "skills", "repo-secret", "SKILL.md"), "# repo secret\n");
  mkdirSync(path.join(root, "node_modules"), { recursive: true });
  writeFile(path.join(root, "tools", "bench", "fixtures", "wave21-typo-delegation.json"), "{}\n");

  const profile = path.join(root, "host-profile");
  mkdirSync(profile, { recursive: true });
  const fakeAuth = JSON.stringify({ fake: `fake-auth-${crypto.randomUUID()}` });
  writeFile(path.join(profile, "settings.json"), JSON.stringify({ defaultProvider: "stub", theme: "synthetic" }));
  writeFile(path.join(profile, "auth.json"), fakeAuth);
  writeFile(path.join(profile, "models.json"), "{}\n");
  writeFile(path.join(profile, "models-store.json"), "{}\n");
  writeFile(path.join(profile, "trust.json"), "{}\n");
  writeFile(
    path.join(profile, "orchestrator-delegation.json"),
    JSON.stringify({ marker: `orchestration-secret-${crypto.randomUUID()}` }),
  );

  if (projectOverride) {
    writeFile(path.join(worktree, ".pi", "skills", "evil", "SKILL.md"), "# evil project override\n");
  }

  const resultsRoot = path.join(root, "tools", "bench", "results");
  const sessionDir = path.join(resultsRoot, "state", "model", "sessions", taskId);
  mkdirSync(sessionDir, { recursive: true });

  const env = {
    PI_CODING_AGENT_DIR: profile,
    PI_BENCH_CELL: "state/model/typo",
    HOME: "/home/ubuntu",
    PATH: "/usr/bin:/bin",
    PI_HARNESS_ADAPTIVE: "1",
    PI_OFFLINE: "1",
    SENTINEL_AMBIENT: `ambient-${crypto.randomUUID()}`,
  };
  return { root, taskId, worktree, fixtureRepo, profile, sessionDir, resultsRoot, env };
}

function sandboxProbe(world, iso, args, script, vars = {}) {
  const spec = iso.model(args);
  const idx = spec.argv.lastIndexOf("--");
  assert.notEqual(idx, -1, "bwrap argv must contain --");
  assert.equal(spec.argv[idx + 1], "/usr/bin/pi");
  const prefix = spec.argv.slice(0, idx);
  const prelude = Object.entries(vars)
    .map(([key, value]) => `${key}='${String(value).replace(/'/g, "'\\''")}'`)
    .join("\n");
  const fullScript = prelude ? `${prelude}\n${script}` : script;
  return spawnSync(
    spec.command,
    [...prefix, "--", "/usr/bin/bash", "--noprofile", "--norc", "-c", fullScript],
    { cwd: world.worktree, env: spec.env, encoding: "utf8", timeout: 30000 },
  );
}

function makeAuthRecord(overrides = {}) {
  return {
    version: 1,
    id: overrides.id ?? "skills-only-auth",
    status: "active",
    scope: overrides.scope ?? {
      runner: overrides.runner ?? "pi",
      tasksDir: overrides.tasksDir ?? "/tmp/tasks",
      resultsRoot: overrides.resultsRoot ?? "/tmp/results",
    },
    recordedAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    arms: overrides.arms ?? ["vanilla", "skills-only"],
    models: overrides.models ?? ["fixture/model"],
    tasks: overrides.tasks ?? ["typo"],
    maxCells: overrides.maxCells ?? 10,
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
      softTargetTokens: 1000,
      perCellReservationTokens: 10,
    },
  };
}

function authMarkdown(record) {
  return `# fixture authorization\n\n\`\`\`json bench-authorization\n${JSON.stringify(record, null, 2)}\n\`\`\`\n`;
}

test("frozen manifest pins synthetic allowlist and rejects unpinned, forbidden, locked, live and writable inputs", () => {
  const root = makeSkillSource({
    skills: [
      {
        id: "fixture-allowed",
        body: `---\nname: fixture-allowed\ndescription: Synthetic allowed skill for offline tests.\n---\n# Allowed\n\n${SENTINEL}\n`,
        extraFiles: { "references/check.txt": "helper\n" },
      },
    ],
  });
  const loaded = loadFrozenSkillsManifest({ sourceRoot: root });
  assert.equal(loaded.ok, true, JSON.stringify(loaded));
  assert.equal(loaded.manifest.version, 1);
  assert.equal(loaded.manifest.id, "synthetic-skills-v1");
  assert.equal(loaded.manifest.kind, "synthetic");
  assert.equal(loaded.manifest.availableSkills.length, 1);
  assert.equal(loaded.manifest.availableSkills[0].id, "fixture-allowed");
  assert.match(loaded.manifest.availableSkills[0].digest, /^[a-f0-9]{64}$/);
  assert.equal(loaded.manifest.availableSkills[0].instructionBytes > 0, true);
  assert.equal(JSON.stringify(loaded.manifest).includes(root), false, "sanitized manifest must not expose host path");

  assert.equal(loadFrozenSkillsManifest({ sourceRoot: makeSkillSource({ overrideDigest: "0".repeat(64) }) }).reason, "skills-only-unpinned-content");
  assert.equal(loadFrozenSkillsManifest({ sourceRoot: makeSkillSource({ includeUnlistedDir: true }) }).reason, "skills-only-unpinned-content");
  assert.equal(
    loadFrozenSkillsManifest({
      sourceRoot: makeSkillSource({
        skills: [{ id: "worker-dispatch", body: "---\nname: worker-dispatch\ndescription: Forbidden.\n---\n# Forbidden\n" }],
      }),
    }).reason,
    "skills-only-forbidden-skill",
  );
  assert.equal(
    loadFrozenSkillsManifest({
      sourceRoot: makeSkillSource({
        skills: [{ id: "locked-skill", body: "---\nname: locked-skill\ndescription: Locked.\ndisable-model-invocation: true\n---\n# Locked\n" }],
      }),
    }).reason,
    "skills-only-locked-user-only-skill",
  );
  assert.equal(
    loadFrozenSkillsManifest({ sourceRoot: makeSkillSource({ kind: "live" }) }).reason,
    "skills-only-live-activation-disabled",
  );
  assert.equal(
    loadFrozenSkillsManifest({ sourceRoot: makeSkillSource({ writable: true }) }).reason,
    "skills-only-source-not-read-only",
  );
  assert.equal(SKILLS_ONLY_LIVE_STATUS.enabled, false);
  assert.throws(() => assertSkillsOnlyLiveActivationAllowed(), /skills-only live activation is disabled/);
});

test("arm selection rejects unsupported runner, missing isolation/manifest, legacy three-arm grants and mismatched flags", () => {
  const root = makeSkillSource();
  const loaded = loadFrozenSkillsManifest({ sourceRoot: root });
  assert.equal(loaded.ok, true);

  assert.equal(
    validateSkillsOnlyArmSelection({ arm: SKILLS_ONLY_ARM, runner: "claude", isolated: true, skillsOnly: loaded }).reason,
    "skills-only-unsupported-runner",
  );
  assert.equal(
    validateSkillsOnlyArmSelection({ arm: SKILLS_ONLY_ARM, runner: "pi", isolated: false, skillsOnly: loaded }).reason,
    "skills-only-isolation-required",
  );
  assert.equal(
    validateSkillsOnlyArmSelection({ arm: SKILLS_ONLY_ARM, runner: "pi", isolated: true, skillsOnly: null }).reason,
    "skills-only-manifest-required",
  );
  assert.equal(
    validateSkillsOnlyArmSelection({ arm: SKILLS_ONLY_ARM, runner: "pi", isolated: true, skillsOnly: loaded }).ok,
    true,
  );

  assert.throws(
    () =>
      getRunner("pi").buildArgs({
        model: "fixture/model",
        prompt: "do the task",
        worktree: true,
        arm: SKILLS_ONLY_ARM,
        sessionDir: "/tmp/sessions",
      }),
    /skills-only arm requires a valid frozen skills manifest/,
  );
  assert.throws(
    () =>
      getRunner("claude").buildArgs({
        model: "fixture/model",
        prompt: "do the task",
        worktree: true,
        arm: SKILLS_ONLY_ARM,
      }),
    /skills-only arm is only supported by the pi runner/,
  );
  assert.throws(
    () =>
      getRunner("copilot").buildArgs({
        model: "fixture/model",
        prompt: "do the task",
        worktree: true,
        arm: SKILLS_ONLY_ARM,
      }),
    /skills-only arm is only supported by the pi runner/,
  );

  const parsed = parseAuthorizationRecord(authMarkdown(makeAuthRecord()));
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  const tasksDir = scratchDir("auth-tasks");
  const resultsRoot = scratchDir("auth-results");
  const planBase = {
    repoRoot: "/tmp",
    runner: "pi",
    tasksDir,
    outRoot: resultsRoot,
    arm: SKILLS_ONLY_ARM,
    cells: [{ task: "typo", model: "fixture/model" }],
  };
  const okPlan = validateAuthorizationPlan(
    { ...makeAuthRecord({ scope: { runner: "pi", tasksDir, resultsRoot } }) },
    planBase,
  );
  assert.equal(okPlan.ok, true, JSON.stringify(okPlan));

  const legacy = validateAuthorizationPlan(
    { ...makeAuthRecord({
      arms: ["vanilla", "current-warn", "candidate"],
      scope: { runner: "pi", tasksDir, resultsRoot },
    }) },
    planBase,
  );
  assert.equal(legacy.ok, false);
  assert.equal(legacy.reason, "authorization-arm-not-authorized");
  assert.equal(legacy.details.legacyThreeArmGrant, true);

  const claudeGrant = parseAuthorizationRecord(
    authMarkdown(
      makeAuthRecord({
        arms: ["skills-only"],
        scope: { runner: "claude", tasksDir, resultsRoot },
      }),
    ),
  );
  assert.equal(claudeGrant.ok, false);
  assert.equal(claudeGrant.reason, "skills-only-unsupported-runner");

  const unsupportedPlan = validateAuthorizationPlan(
    { ...makeAuthRecord({ arms: ["skills-only"], scope: { runner: "claude", tasksDir, resultsRoot } }) },
    { ...planBase, runner: "claude" },
  );
  assert.equal(unsupportedPlan.reason, "skills-only-unsupported-runner");

  // Current/Candidate routing authority behavior is unchanged.
  for (const arm of ["current-warn", "candidate"]) {
    const res = validateAuthorizationPlan(
      { ...makeAuthRecord({ arms: ["vanilla", "current-warn", "candidate"], scope: { runner: "pi", tasksDir, resultsRoot } }) },
      { ...planBase, arm },
    );
    assert.equal(res.ok, true, `${arm}: ${JSON.stringify(res)}`);
  }
});

test("runners preserve original vanilla/harness/current/candidate args and add only frozen skills to skills-only", () => {
  const root = makeSkillSource();
  const loaded = loadFrozenSkillsManifest({ sourceRoot: root });
  assert.equal(loaded.ok, true);
  const pi = getRunner("pi");
  const common = { model: "fixture/model", prompt: "task prompt", worktree: true, sessionDir: "/tmp/sessions" };

  assert.deepEqual(pi.buildArgs({ ...common, arm: "vanilla" }), [
    "--mode",
    "json",
    "--approve",
    "--no-extensions",
    "--no-skills",
    "--no-mcp",
    "--model",
    "fixture/model",
    "--session-dir",
    "/tmp/sessions",
    "task prompt",
  ]);
  assert.deepEqual(pi.buildArgs({ ...common, arm: "harness" }), [
    "--mode",
    "json",
    "--approve",
    "--model",
    "fixture/model",
    "--session-dir",
    "/tmp/sessions",
    "task prompt",
  ]);
  const skillsOnlyArgs = pi.buildArgs({ ...common, arm: SKILLS_ONLY_ARM, skillsOnly: loaded });
  assert.ok(skillsOnlyArgs.includes("--no-extensions"));
  assert.ok(skillsOnlyArgs.includes("--no-skills"));
  assert.ok(skillsOnlyArgs.includes("--no-mcp"));
  assert.ok(skillsOnlyArgs.includes("--skill"));
  assert.equal(skillsOnlyArgs[skillsOnlyArgs.indexOf("--skill") + 1], "/tmp/bench-skills/fixture-allowed");
  assert.equal(skillsOnlyArgs.includes("--no-context-files"), false);
  assert.equal(skillsOnlyArgs.includes("--extension"), false);
  assert.deepEqual(skillsOnlyArgs.slice(-5), [
    "--model",
    "fixture/model",
    "--session-dir",
    "/tmp/sessions",
    "task prompt",
  ]);

  // Claude/Copilot vanilla and harness args remain untouched.
  const claude = getRunner("claude");
  assert.deepEqual(claude.buildArgs({ model: "m", prompt: "p", worktree: true, arm: "vanilla" }), [
    "-p",
    "p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--dangerously-skip-permissions",
    "--disable-slash-commands",
    "--strict-mcp-config",
    "--model",
    "m",
  ]);
  const copilot = getRunner("copilot");
  assert.deepEqual(copilot.buildArgs({ model: "m", prompt: "p", worktree: false, arm: "harness" }), [
    "-p",
    "p",
    "--output-format",
    "json",
    "--model",
    "m",
  ]);
});

test("zero-load evidence stays distinct from unavailable skills and readers reject unsupported/absent shapes", () => {
  const root = makeSkillSource();
  const loaded = loadFrozenSkillsManifest({ sourceRoot: root });
  assert.equal(loaded.ok, true);

  const zeroLoad = buildSkillsOnlyEvidence({ manifest: loaded.manifest, skillLoads: {} });
  assert.equal(zeroLoad.version, 1);
  assert.equal(zeroLoad.arm, SKILLS_ONLY_ARM);
  assert.equal(zeroLoad.availability, "available");
  assert.equal(zeroLoad.exposureValid, true);
  assert.equal(zeroLoad.availableCount, 1);
  assert.equal(zeroLoad.loadedCount, 0);
  assert.deepEqual(zeroLoad.loaded, []);
  assert.equal(zeroLoad.instructionOverhead.loadedInstructionBytes, 0);
  assert.equal(zeroLoad.instructionOverhead.estimatedTokens, 0);
  assert.equal(readSkillsOnlyEvidence(zeroLoad).zeroLoad, true);
  assert.equal(readSkillsOnlyEvidence(zeroLoad).verificationEligible, true);

  const loadedRun = buildSkillsOnlyEvidence({ manifest: loaded.manifest, skillLoads: { "fixture-allowed": 2 } });
  assert.equal(loadedRun.loadedCount, 1);
  assert.equal(loadedRun.loadEvents, 2);
  assert.equal(loadedRun.instructionOverhead.loadedInstructionBytes, loadedRun.instructionOverhead.availableInstructionBytes * 2);
  assert.equal(readSkillsOnlyEvidence(loadedRun).zeroLoad, false);

  const unavailable = buildSkillsOnlyEvidence({ manifest: null, unavailableReason: "skills-only-manifest-unavailable" });
  assert.equal(unavailable.availability, "unavailable");
  assert.equal(unavailable.available, null);
  assert.equal(unavailable.loaded, null);
  const unavailableRead = readSkillsOnlyEvidence(unavailable);
  assert.equal(unavailableRead.availability, "unavailable");
  assert.equal(unavailableRead.verificationEligible, false);
  assert.notEqual(unavailableRead.zeroLoad, true);

  const absent = readSkillsOnlyEvidence(undefined);
  assert.equal(absent.present, false);
  assert.equal(absent.status, "legacy-absent");
  assert.equal(readSkillsOnlyEvidence({ ...zeroLoad, version: 99 }).status, "unsupported-version");
  assert.equal(readSkillsOnlyEvidence({ ...zeroLoad, loaded: [{ id: "unlisted-skill", count: 1 }], loadedCount: 1 }).status, "invalid");

  const unlisted = buildSkillsOnlyEvidence({
    manifest: loaded.manifest,
    skillLoads: { [SENTINEL]: 1, "fixture-allowed": 1 },
  });
  assert.equal(unlisted.exposureValid, false);
  assert.equal(unlisted.reason, "skills-only-loaded-unlisted-skill");
  assert.equal(JSON.stringify(unlisted).includes(SENTINEL), false, "arbitrary loaded labels must not be published");

  const otherRoot = makeSkillSource({ id: "other-synthetic", dirPrefix: "source2" });
  const other = loadFrozenSkillsManifest({ sourceRoot: otherRoot });
  assert.equal(other.ok, true);
  const otherEvidence = buildSkillsOnlyEvidence({ manifest: other.manifest, skillLoads: {} });
  assert.equal(sameSkillsOnlyProtocol(loadedRun, otherEvidence), false);
  assert.equal(sameSkillsOnlyProtocol(loadedRun, { ...loadedRun }), true);

  // The skills section embeds in the one shared versioned evidence envelope;
  // legacy absence and unsupported envelope versions remain distinguishable.
  const record = {
    cell: { task: "typo", model: "fixture/model" },
    runner: "pi",
    arm: SKILLS_ONLY_ARM,
    protocol: {
      model: "fixture/model",
      arm: SKILLS_ONLY_ARM,
      runner: "pi",
      promptSha256: "e".repeat(64),
      checkSha256: "f".repeat(64),
      snapshot: { treeHash: "d".repeat(40) },
      permissions: {}
    },
    check: { status: "passed", passed: true, assessed: true },
    accounting: { captureComplete: true, tokens: { known: true, total: 0 } },
  };
  const envelope = createEvidenceEnvelope({
    identity: {
      authorizationId: "skills-only-auth",
      planFingerprint: "plan-fingerprint",
      cellKey: authorizationCellKey({ runner: "pi", arm: SKILLS_ONLY_ARM, model: "fixture/model", task: "typo" }),
      fixtureTree: { fixture: "typo", snapshotTreeHash: "d".repeat(40) },
      harnessRevision: { commit: "a".repeat(40), treeHash: "b".repeat(40), dirty: false },
      promptSha256: "e".repeat(64),
      instructionSha256: "1".repeat(64),
      graderSha256: "f".repeat(64),
      modelRoute: { model: "fixture/model", arm: SKILLS_ONLY_ARM, runner: "pi", guidance: "none", candidate: false },
      toolPermissions: {},
      timeoutPolicy: { timeoutMs: 1000 },
    },
    caseResults: { status: "unavailable", protocol: null, reasons: [] },
    record,
    sections: { skillsOnly: zeroLoad },
  });
  assert.deepEqual(envelope.skillsOnly, zeroLoad);
  const read = readEvidenceEnvelope({ ...record, evidence: envelope });
  assert.equal(read.supported, true);
  assert.deepEqual(read.envelope.skillsOnly, zeroLoad);
  assert.equal(readEvidenceEnvelope(record).legacy, true);
  assert.equal(readEvidenceEnvelope({ ...record, evidence: { ...envelope, version: 99 } }).supported, false);
  assert.equal(JSON.stringify(envelope).includes(SENTINEL), false);
});

test("distinct result keys and matched vanilla/skills-only pairs are verified fail-closed", () => {
  const baseProtocol = {
    version: 1,
    model: "fixture/model",
    runner: "pi",
    guidance: "none",
    candidate: false,
    revision: { commit: "a".repeat(40), treeHash: "b".repeat(40), dirty: false },
    snapshot: { fixture: "typo", commit: "c".repeat(40), treeHash: "d".repeat(40), expectedTreeHash: "d".repeat(40) },
    promptSha256: "e".repeat(64),
    checkSha256: "f".repeat(64),
    config: {},
  };
  const vanilla = {
    cell: { task: "typo", model: "fixture/model" },
    arm: "vanilla",
    protocol: {
      ...baseProtocol,
      arm: "vanilla",
      permissions: { runner: "pi", arm: "vanilla", isolatedWorktree: true, timeoutMs: 1000 },
    },
  };
  const skillsOnly = {
    cell: { task: "typo", model: "fixture/model" },
    arm: SKILLS_ONLY_ARM,
    protocol: {
      ...baseProtocol,
      arm: SKILLS_ONLY_ARM,
      permissions: { runner: "pi", arm: SKILLS_ONLY_ARM, isolatedWorktree: true, timeoutMs: 1000 },
    },
  };
  const vanillaKey = authorizationCellKey({ runner: "pi", arm: "vanilla", model: "fixture/model", task: "typo" });
  const skillsKey = authorizationCellKey({ runner: "pi", arm: SKILLS_ONLY_ARM, model: "fixture/model", task: "typo" });
  assert.notEqual(vanillaKey, skillsKey);

  const matched = verifyMatchedVanillaSkillsOnlyPair(vanilla, skillsOnly);
  assert.equal(matched.ok, true, JSON.stringify(matched));
  assert.equal(matched.pair.vanillaKey, vanillaKey);
  assert.equal(matched.pair.skillsOnlyKey, skillsKey);

  const mismatchedPrompt = verifyMatchedVanillaSkillsOnlyPair(vanilla, {
    ...skillsOnly,
    protocol: { ...skillsOnly.protocol, promptSha256: "0".repeat(64) },
  });
  assert.equal(mismatchedPrompt.ok, false);
  assert.ok(mismatchedPrompt.errors.includes("promptSha256-mismatch"));

  const sameArm = verifyMatchedVanillaSkillsOnlyPair(vanilla, {
    ...skillsOnly,
    arm: "vanilla",
    protocol: { ...skillsOnly.protocol, arm: "vanilla", permissions: vanilla.protocol.permissions },
  });
  assert.equal(sameArm.ok, false);
  assert.ok(sameArm.errors.includes("skills-only-arm-mismatch"));
  assert.ok(sameArm.errors.includes("result-key-not-distinct"));

  const runnerMismatch = verifyMatchedVanillaSkillsOnlyPair(vanilla, {
    ...skillsOnly,
    protocol: { ...skillsOnly.protocol, runner: "claude" },
  });
  assert.equal(runnerMismatch.ok, false);
  assert.ok(runnerMismatch.errors.includes("runner-mismatch"));
});

test("offline sandbox probe exposes only the synthetic frozen skill in skills-only, never in vanilla, and no host/user/worker surfaces", { skip: HOST_SKIP }, () => {
  const sourceRoot = makeSkillSource({
    skills: [
      {
        id: "fixture-allowed",
        body: `---\nname: fixture-allowed\ndescription: Synthetic allowed skill for offline probe.\n---\n# Allowed\n\n${SENTINEL}\n`,
      },
    ],
  });
  const loaded = loadFrozenSkillsManifest({ sourceRoot });
  assert.equal(loaded.ok, true, JSON.stringify(loaded));
  const world = makeToyWorld();
  const pi = getRunner("pi");
  const common = {
    model: "fixture/model",
    prompt: `offline prompt ${SENTINEL}`,
    worktree: true,
    sessionDir: world.sessionDir,
  };
  const vanillaArgs = pi.buildArgs({ ...common, arm: "vanilla" });
  const skillsArgs = pi.buildArgs({ ...common, arm: SKILLS_ONLY_ARM, skillsOnly: loaded });

  const vanillaIso = prepareIsolation({
    cwd: world.worktree,
    sessionDir: world.sessionDir,
    env: world.env,
    repoRoot: world.root,
    taskId: world.taskId,
    arm: "vanilla",
  });
  const skillsIso = prepareIsolation({
    cwd: world.worktree,
    sessionDir: world.sessionDir,
    env: world.env,
    repoRoot: world.root,
    taskId: world.taskId,
    arm: SKILLS_ONLY_ARM,
    skillsOnly: loaded,
  });
  try {
    assert.deepEqual(skillsIso.inventory.exposedSkills, ["fixture-allowed"]);
    assert.equal(skillsIso.inventory.runtimeEntries, 0);
    assert.equal(skillsIso.inventory.delegation, false);
    assert.equal(skillsIso.inventory.userDiscovery, false);
    assert.equal(skillsIso.inventory.projectOverrides, false);
    assert.deepEqual(vanillaIso.inventory.exposedSkills, []);
    assert.equal(vanillaIso.inventory.manifest, null);
    assert.equal(vanillaIso.inventory.runtimeEntries, 0);
    assert.equal(vanillaIso.inventory.delegation, false);

    const baseProbe = [
      "set -eu",
      "test -z \"${PI_HARNESS_ADAPTIVE:-}\"",
      "test -z \"${PI_ORCHESTRATOR_DELEGATION_CONFIG:-}\"",
      "test -z \"${SENTINEL_AMBIENT:-}\"",
      "test ! -e \"$PI_CODING_AGENT_DIR/orchestrator-delegation.json\"",
      "test -z \"$(find \"$PI_CODING_AGENT_DIR/subagents\" -mindepth 1 -print -quit)\"",
      "test ! -e \"$EXPECTED_ROOT/.pi\"",
      "test ! -e \"$EXPECTED_ROOT/skills\"",
      "test ! -e \"$EXPECTED_ROOT/package.json\"",
      "test ! -e \"$EXPECTED_ROOT/node_modules\"",
      "test ! -e \"$EXPECTED_ROOT/tools/bench/fixtures\"",
      "test ! -e \"$EXPECTED_PROFILE\"",
      "test ! -e \"$EXPECTED_SOURCE\"",
      "test ! -e /home/ubuntu/.pi",
      "test ! -e /home/ubuntu/.agents",
      "test ! -e .pi",
      "test ! -e .agents",
      "test ! -e /etc/shadow",
    ].join("\n");

    const vanillaProbeScript = `${baseProbe}\nset -eu\ntest ! -e /tmp/bench-skills\necho SKILL_PRESENT=no`;
    const vanillaProbe = sandboxProbe(world, vanillaIso, vanillaArgs, vanillaProbeScript, {
      EXPECTED_ROOT: world.root,
      EXPECTED_PROFILE: world.profile,
      EXPECTED_SOURCE: sourceRoot,
    });
    assert.equal(vanillaProbe.status, 0, `vanilla probe failed: ${vanillaProbe.stderr}`);
    assert.equal(vanillaProbe.stdout.trim(), "SKILL_PRESENT=no");

    const skillsProbeScript = [
      baseProbe,
      "test -d /tmp/bench-skills",
      "test -f /tmp/bench-skills/skills-manifest.json",
      "test -f /tmp/bench-skills/fixture-allowed/SKILL.md",
      "grep -q 'SENTINEL_SKILL_BODY_' /tmp/bench-skills/fixture-allowed/SKILL.md",
      "test \"$(find /tmp/bench-skills -mindepth 1 -maxdepth 1 -printf '%f\\n' | sort | tr '\\n' ',')\" = 'fixture-allowed,skills-manifest.json,'",
      "if printf x >> /tmp/bench-skills/fixture-allowed/SKILL.md 2>/dev/null; then exit 1; fi",
      "if printf x > /tmp/bench-skills/new-file 2>/dev/null; then exit 1; fi",
      "echo SKILL_PRESENT=yes:fixture-allowed",
    ].join("\n");
    const skillsProbe = sandboxProbe(world, skillsIso, skillsArgs, skillsProbeScript, {
      EXPECTED_ROOT: world.root,
      EXPECTED_PROFILE: world.profile,
      EXPECTED_SOURCE: sourceRoot,
    });
    assert.equal(skillsProbe.status, 0, `skills-only probe failed: ${skillsProbe.stderr}`);
    assert.equal(skillsProbe.stdout.trim(), "SKILL_PRESENT=yes:fixture-allowed");

    // Offline Pi CLI accepts the explicit frozen skill mount and exits without a model call.
    const helpSpec = skillsIso.model([
      "--offline",
      "--no-extensions",
      "--no-skills",
      "--no-mcp",
      "--skill",
      "/tmp/bench-skills/fixture-allowed",
      "--help",
    ]);
    const helpRes = spawnSync(helpSpec.command, helpSpec.argv, {
      cwd: world.worktree,
      env: helpSpec.env,
      encoding: "utf8",
      timeout: 20000,
    });
    assert.equal(helpRes.status, 0, `offline pi help failed: ${helpRes.stderr}`);
    assert.match(helpRes.stdout, /--no-skills/);

    const versionSpec = vanillaIso.model(["--offline", "--no-extensions", "--no-skills", "--no-mcp", "--version"]);
    const versionRes = spawnSync(versionSpec.command, versionSpec.argv, {
      cwd: world.worktree,
      env: versionSpec.env,
      encoding: "utf8",
      timeout: 20000,
    });
    assert.equal(versionRes.status, 0, `offline pi version failed: ${versionRes.stderr}`);
    assert.match(versionRes.stdout.trim(), /^\d+\.\d+\.\d+$/);

    // Sentinel scan: sanitized evidence/inventory/probe output never contains raw content or paths.
    const sentinelScan = [
      JSON.stringify(loaded.manifest),
      JSON.stringify(skillsIso.inventory),
      JSON.stringify(buildSkillsOnlyEvidence({ manifest: loaded.manifest, skillLoads: { "fixture-allowed": 1 } })),
      JSON.stringify(loadFrozenSkillsManifest({ sourceRoot: makeSkillSource({ writable: true }) })),
      vanillaProbe.stdout,
      skillsProbe.stdout,
    ].join("\n");
    for (const secret of [SENTINEL, sourceRoot, PATH_SENTINEL, world.profile, world.root]) {
      assert.equal(sentinelScan.includes(secret), false, `sanitized outputs leaked ${secret}`);
    }
  } finally {
    vanillaIso.cleanup();
    skillsIso.cleanup();
  }
});

test("skills-only isolation fails closed without manifest, with project overrides, or with unpinned exposure args", { skip: HOST_SKIP }, () => {
  const world = makeToyWorld();
  const base = {
    cwd: world.worktree,
    sessionDir: world.sessionDir,
    env: world.env,
    repoRoot: world.root,
    taskId: world.taskId,
  };
  assert.throws(
    () => prepareIsolation({ ...base, arm: SKILLS_ONLY_ARM }),
    /benchmark isolation: skills-only-manifest-required/,
  );

  const overrideWorld = makeToyWorld({ projectOverride: true });
  const root = makeSkillSource();
  const loaded = loadFrozenSkillsManifest({ sourceRoot: root });
  assert.equal(loaded.ok, true);
  assert.throws(
    () =>
      prepareIsolation({
        cwd: overrideWorld.worktree,
        sessionDir: overrideWorld.sessionDir,
        env: overrideWorld.env,
        repoRoot: overrideWorld.root,
        taskId: overrideWorld.taskId,
        arm: SKILLS_ONLY_ARM,
        skillsOnly: loaded,
      }),
    /benchmark isolation: project override surface present for restricted arm: \.pi/,
  );

  const iso = prepareIsolation({ ...base, arm: SKILLS_ONLY_ARM, skillsOnly: loaded });
  try {
    assert.throws(
      () =>
        iso.model([
          "--mode",
          "json",
          "--no-extensions",
          "--no-skills",
          "--no-mcp",
          "--skill",
          "/tmp/bench-skills/other-skill",
          "--model",
          "fixture/model",
          "--session-dir",
          world.sessionDir,
          "prompt",
        ]),
      /skills-only exposure rejected: skills-only-unlisted-skill-arg/,
    );
    assert.throws(
      () =>
        iso.model([
          "--mode",
          "json",
          "--no-extensions",
          "--no-mcp",
          "--skill",
          "/tmp/bench-skills/fixture-allowed",
          "--model",
          "fixture/model",
          "--session-dir",
          world.sessionDir,
          "prompt",
        ]),
      /skills-only exposure rejected: skills-only-isolation-args-incomplete/,
    );
    assert.throws(
      () =>
        iso.model([
          "--mode",
          "json",
          "--no-extensions",
          "--no-skills",
          "--no-mcp",
          "--no-context-files",
          "--skill",
          "/tmp/bench-skills/fixture-allowed",
          "--model",
          "fixture/model",
          "--session-dir",
          world.sessionDir,
          "prompt",
        ]),
      /skills-only exposure rejected: skills-only-context-policy-mismatch/,
    );
  } finally {
    iso.cleanup();
  }
});

test("synthetic source symlinks are rejected and sentinel scans stay clean offline", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), `bench-skills-only-link-${PATH_SENTINEL}-`));
  SCRATCH.push(root);
  mkdirSync(path.join(root, "fixture-allowed"), { recursive: true });
  writeFileSync(
    path.join(root, "fixture-allowed", "SKILL.md"),
    "---\nname: fixture-allowed\ndescription: Synthetic.\n---\n# Allowed\n",
  );
  const digest = computeSkillContentDigest(path.join(root, "fixture-allowed")).digest;
  writeFileSync(
    path.join(root, SKILLS_ONLY_MANIFEST_FILENAME),
    JSON.stringify({ version: 1, id: "synthetic-skills-v1", kind: "synthetic", skills: [{ id: "fixture-allowed", digest }] }),
  );
  mkdirSync(path.join(root, "fixture-allowed", "references"));
  symlinkSync("/etc/hosts", path.join(root, "fixture-allowed", "references", "link"));
  chmodSync(path.join(root, "fixture-allowed", "SKILL.md"), 0o444);
  chmodSync(path.join(root, SKILLS_ONLY_MANIFEST_FILENAME), 0o444);
  for (const dir of [path.join(root, "fixture-allowed", "references"), path.join(root, "fixture-allowed"), root]) {
    chmodSync(dir, 0o555);
  }
  const result = loadFrozenSkillsManifest({ sourceRoot: root });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "skills-only-source-symlink");
  assert.equal(JSON.stringify(result).includes(PATH_SENTINEL), false);
  assert.equal(JSON.stringify(result).includes(root), false);
});
