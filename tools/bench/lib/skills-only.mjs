// Opt-in `--arm skills-only` foundations for the benchmark.
//
// This module is deliberately offline and synthetic-only: there is no owner
// approved real skills allowlist and no live activation path. A caller supplies
// a frozen manifest in a read-only source directory; loadFrozenSkillsManifest
// validates every file, pins content digests, rejects unpinned/locked/forbidden
// skills and returns only sanitized IDs/counts/digests for publication. Paths
// stay internal for mounting/argv construction and never enter evidence or
// inventory output.
//
// Evidence produced here is a field segment designed to sit inside the shared
// versioned benchmark evidence envelope (owned by the envelope integration),
// not a parallel top-level envelope.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const SKILLS_ONLY_ARM = "skills-only";
export const SKILLS_ONLY_RUNNER = "pi";
export const SKILLS_ONLY_MANIFEST_FILENAME = "skills-manifest.json";
export const SKILLS_ONLY_MANIFEST_VERSION = 1;
export const SKILLS_ONLY_EVIDENCE_VERSION = 1;
export const SKILLS_ONLY_SANDBOX_ROOT = "/tmp/bench-skills";
export const SKILLS_ONLY_LIVE_STATUS = Object.freeze({
  enabled: false,
  reason: "owner-allowlist-not-approved",
});

const SKILL_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const FORBIDDEN_SKILL_ID_RE =
  /(?:^|-)(?:orchestrat\w*|worker\w*|subagent\w*|delegat\w*|candidate\w*|harness\w*)(?:-|$)/;
const MANIFEST_KEYS = new Set(["version", "id", "kind", "skills"]);
const SKILL_ENTRY_KEYS = new Set(["id", "digest"]);
const MAX_SKILL_FILES = 128;
const MAX_SKILL_FILE_BYTES = 512 * 1024;
const MAX_SKILL_TOTAL_BYTES = 2 * 1024 * 1024;

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function isSkillsOnlyArm(arm) {
  return arm === SKILLS_ONLY_ARM;
}

export function skillsOnlySandboxPath(id) {
  return `${SKILLS_ONLY_SANDBOX_ROOT}/${id}`;
}

function fail(reason, details = {}) {
  return { ok: false, reason, errors: [reason], details };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function hasExactKeys(value, allowed, required = []) {
  const keys = Object.keys(value);
  const missing = required.filter((key) => !Object.hasOwn(value, key));
  const unknown = keys.filter((key) => !allowed.has(key));
  return { missing, unknown };
}

function isReadOnlyMode(mode) {
  return (mode & 0o222) === 0;
}

function assertReadOnlyPath(targetPath, kind) {
  let st;
  try {
    st = fs.lstatSync(targetPath);
  } catch {
    return { ok: false, reason: `skills-only-source-${kind}-missing` };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: "skills-only-source-symlink" };
  if (kind === "dir" && !st.isDirectory()) return { ok: false, reason: "skills-only-source-not-directory" };
  if (kind === "file" && !st.isFile()) return { ok: false, reason: "skills-only-source-not-regular-file" };
  if (!isReadOnlyMode(st.mode)) return { ok: false, reason: "skills-only-source-not-read-only" };
  return { ok: true, st };
}

function canonicalReadOnlyRoot(sourceRoot) {
  if (!isNonEmptyString(sourceRoot)) return fail("skills-only-source-root-invalid");
  if (sourceRoot.includes("\0")) return fail("skills-only-source-root-invalid");
  if (!path.isAbsolute(sourceRoot)) return fail("skills-only-source-root-invalid");
  const resolved = path.resolve(sourceRoot);
  let real;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    return fail("skills-only-source-root-missing");
  }
  if (real !== resolved) return fail("skills-only-source-root-symlink");
  const checked = assertReadOnlyPath(real, "dir");
  if (!checked.ok) return fail(checked.reason);
  return { ok: true, root: real };
}

function parseFrontmatter(text) {
  const normalized = typeof text === "string" ? text.replace(/\r\n?/g, "\n") : "";
  if (!normalized.startsWith("---\n")) return null;
  const end = normalized.indexOf("\n---", 4);
  if (end === -1) return null;
  const body = normalized.slice(4, end);
  const fields = {};
  for (const line of body.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const idx = line.indexOf(":");
    if (idx <= 0) return null;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    fields[key] = value;
  }
  return fields;
}

function isTruthyFrontmatterValue(value) {
  return typeof value === "string" && /^(?:true|yes|1)$/i.test(value.trim());
}

function walkSkillFiles(dir, relPrefix, files, state, { requireReadOnly = false } = {}) {
  if (requireReadOnly) {
    try {
      if (!isReadOnlyMode(fs.lstatSync(dir).mode)) return { ok: false, reason: "skills-only-source-not-read-only" };
    } catch {
      return { ok: false, reason: "skills-only-source-unreadable" };
    }
  }
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return { ok: false, reason: "skills-only-source-unreadable" };
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      return { ok: false, reason: "skills-only-source-unreadable" };
    }
    if (st.isSymbolicLink()) return { ok: false, reason: "skills-only-source-symlink" };
    if (st.isDirectory()) {
      const nested = walkSkillFiles(abs, rel, files, state, { requireReadOnly });
      if (!nested.ok) return nested;
      continue;
    }
    if (!st.isFile()) return { ok: false, reason: "skills-only-source-special-file" };
    if (requireReadOnly && !isReadOnlyMode(st.mode)) return { ok: false, reason: "skills-only-source-not-read-only" };
    if (state.fileCount >= MAX_SKILL_FILES) return { ok: false, reason: "skills-only-source-too-large" };
    if (st.size > MAX_SKILL_FILE_BYTES) return { ok: false, reason: "skills-only-source-too-large" };
    if (state.totalBytes + st.size > MAX_SKILL_TOTAL_BYTES) {
      return { ok: false, reason: "skills-only-source-too-large" };
    }
    let bytes;
    try {
      bytes = fs.readFileSync(abs);
    } catch {
      return { ok: false, reason: "skills-only-source-unreadable" };
    }
    state.fileCount += 1;
    state.totalBytes += st.size;
    files.push({ rel, bytes });
  }
  return { ok: true };
}

function computeSkillDigest(files) {
  const hash = crypto.createHash("sha256");
  for (const file of [...files].sort((a, b) => a.rel.localeCompare(b.rel))) {
    hash.update(`file:${file.rel}\n`);
    hash.update(String(file.bytes.length));
    hash.update("\n");
    hash.update(file.bytes);
    hash.update("\n");
  }
  return hash.digest("hex");
}

/**
 * Public deterministic content digest for a skill directory. Rejects symlinks,
 * special files, unreadable content and oversized directories by throwing an
 * Error with a bounded reason code (no paths).
 */
export function computeSkillContentDigest(skillDir) {
  const files = [];
  const state = { fileCount: 0, totalBytes: 0 };
  const walked = walkSkillFiles(path.resolve(skillDir), "", files, state);
  if (!walked.ok) {
    const err = new Error(walked.reason);
    err.reason = walked.reason;
    throw err;
  }
  return {
    digest: computeSkillDigest(files),
    files: files.length,
    bytes: state.totalBytes,
  };
}

function validateSkillDirectory({ root, id, expectedDigest, expectedBytes }) {
  if (!SKILL_ID_RE.test(id) || id.length > 64) return fail("skills-only-skill-id-invalid");
  if (FORBIDDEN_SKILL_ID_RE.test(id)) return fail("skills-only-forbidden-skill");
  const dir = path.join(root, id);
  const dirCheck = assertReadOnlyPath(dir, "dir");
  if (!dirCheck.ok) {
    return fail(dirCheck.reason === "skills-only-source-not-read-only" ? dirCheck.reason : "skills-only-unpinned-content");
  }
  const files = [];
  const state = { fileCount: 0, totalBytes: 0 };
  const walked = walkSkillFiles(dir, "", files, state, { requireReadOnly: true });
  if (!walked.ok) return fail(walked.reason);
  const skillFile = files.find((file) => file.rel === "SKILL.md");
  if (!skillFile) return fail("skills-only-skill-missing-skill-md");
  const text = skillFile.bytes.toString("utf8");
  const frontmatter = parseFrontmatter(text);
  if (!frontmatter) return fail("skills-only-skill-malformed-frontmatter");
  if (isTruthyFrontmatterValue(frontmatter["disable-model-invocation"])) {
    return fail("skills-only-locked-user-only-skill");
  }
  if (frontmatter.name !== id) return fail("skills-only-skill-name-mismatch");
  if (!isNonEmptyString(frontmatter.description)) return fail("skills-only-skill-description-missing");
  const digest = computeSkillDigest(files);
  if (digest !== expectedDigest) return fail("skills-only-unpinned-content");
  if (expectedBytes !== null && state.totalBytes !== expectedBytes) return fail("skills-only-unpinned-content");
  return {
    ok: true,
    skill: {
      id,
      digest,
      instructionBytes: skillFile.bytes.length,
    },
  };
}

/**
 * Load and validate a frozen synthetic skills manifest from a read-only source
 * root. The root must contain `skills-manifest.json` and only the skill
 * directories listed by it; every directory/file must be non-writable, contain
 * no symlinks or special files, pin matching content digests, and avoid
 * forbidden/locked skills. Returns a sanitized manifest plus internal paths for
 * mounting; no paths are placed in `manifest`.
 */
export function loadFrozenSkillsManifest({ sourceRoot } = {}) {
  const rootCheck = canonicalReadOnlyRoot(sourceRoot);
  if (!rootCheck.ok) return rootCheck;
  const root = rootCheck.root;
  const manifestPath = path.join(root, SKILLS_ONLY_MANIFEST_FILENAME);
  const manifestCheck = assertReadOnlyPath(manifestPath, "file");
  if (!manifestCheck.ok) return fail(manifestCheck.reason);

  let raw;
  try {
    raw = fs.readFileSync(manifestPath);
  } catch {
    return fail("skills-only-manifest-unreadable");
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    return fail("skills-only-manifest-invalid");
  }
  if (!isPlainObject(parsed)) return fail("skills-only-manifest-invalid");

  const keys = hasExactKeys(parsed, MANIFEST_KEYS, ["version", "id", "kind", "skills"]);
  if (keys.missing.length > 0 || keys.unknown.length > 0) return fail("skills-only-manifest-invalid");
  if (parsed.version !== SKILLS_ONLY_MANIFEST_VERSION) return fail("skills-only-manifest-version-unsupported");
  if (!isNonEmptyString(parsed.id) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(parsed.id)) {
    return fail("skills-only-manifest-id-invalid");
  }
  if (parsed.kind !== "synthetic") {
    return fail("skills-only-live-activation-disabled");
  }
  if (!Array.isArray(parsed.skills) || parsed.skills.length === 0) {
    return fail("skills-only-manifest-invalid");
  }

  const rootEntries = fs
    .readdirSync(root, { withFileTypes: true })
    .map((entry) => entry.name)
    .sort();
  const listedIds = [];
  const seen = new Set();
  for (let index = 0; index < parsed.skills.length; index += 1) {
    const entry = parsed.skills[index];
    if (!isPlainObject(entry)) return fail("skills-only-manifest-invalid");
    const entryKeys = hasExactKeys(entry, SKILL_ENTRY_KEYS, ["id", "digest"]);
    if (entryKeys.missing.length > 0 || entryKeys.unknown.length > 0) {
      return fail("skills-only-manifest-invalid");
    }
    if (!isNonEmptyString(entry.id) || !SKILL_ID_RE.test(entry.id) || entry.id.length > 64) {
      return fail("skills-only-skill-id-invalid");
    }
    if (seen.has(entry.id)) return fail("skills-only-manifest-duplicate-skill");
    seen.add(entry.id);
    if (typeof entry.digest !== "string" || !SHA256_RE.test(entry.digest)) {
      return fail("skills-only-unpinned-content");
    }
    listedIds.push(entry.id);
  }

  const expectedRootEntries = [SKILLS_ONLY_MANIFEST_FILENAME, ...listedIds].sort();
  if (
    rootEntries.length !== expectedRootEntries.length ||
    rootEntries.some((name, index) => name !== expectedRootEntries[index])
  ) {
    return fail("skills-only-unpinned-content");
  }

  const availableSkills = [];
  const skillPaths = [];
  for (const entry of parsed.skills) {
    const validated = validateSkillDirectory({ root, id: entry.id, expectedDigest: entry.digest, expectedBytes: null });
    if (!validated.ok) return validated;
    availableSkills.push(validated.skill);
    skillPaths.push({
      id: entry.id,
      hostPath: path.join(root, entry.id),
      sandboxPath: skillsOnlySandboxPath(entry.id),
    });
  }
  availableSkills.sort((a, b) => a.id.localeCompare(b.id));
  skillPaths.sort((a, b) => a.id.localeCompare(b.id));

  const manifest = Object.freeze({
    version: SKILLS_ONLY_MANIFEST_VERSION,
    id: parsed.id,
    kind: "synthetic",
    digest: sha256(raw),
    availableSkills: Object.freeze(availableSkills.map((skill) => Object.freeze({ ...skill }))),
  });
  return {
    ok: true,
    manifest,
    sourceRoot: root,
    skillPaths: Object.freeze(skillPaths.map((entry) => Object.freeze({ ...entry }))),
  };
}

/**
 * Validate a loaded manifest object again from its read-only source and ensure
 * it still matches the pinned digest. Used by runners/isolation so a forged or
 * stale descriptor cannot bypass manifest validation.
 */
export function validateLoadedSkillsOnlyManifest(loaded) {
  if (!isPlainObject(loaded) || loaded.ok !== true) {
    return fail("skills-only-manifest-required");
  }
  if (!isNonEmptyString(loaded.sourceRoot)) return fail("skills-only-manifest-required");
  if (!isPlainObject(loaded.manifest)) return fail("skills-only-manifest-required");
  const reloaded = loadFrozenSkillsManifest({ sourceRoot: loaded.sourceRoot });
  if (!reloaded.ok) return reloaded;
  if (
    reloaded.manifest.id !== loaded.manifest.id ||
    reloaded.manifest.digest !== loaded.manifest.digest ||
    reloaded.manifest.version !== loaded.manifest.version ||
    reloaded.manifest.availableSkills.length !== (Array.isArray(loaded.manifest.availableSkills)
      ? loaded.manifest.availableSkills.length
      : -1)
  ) {
    return fail("skills-only-manifest-changed");
  }
  const expected = reloaded.manifest.availableSkills;
  for (let index = 0; index < expected.length; index += 1) {
    const actual = loaded.manifest.availableSkills[index];
    if (!isPlainObject(actual) || actual.id !== expected[index].id || actual.digest !== expected[index].digest) {
      return fail("skills-only-manifest-changed");
    }
  }
  return reloaded;
}

/**
 * Assert skills-only live activation is unavailable until an owner-approved
 * allowlist exists. Kept as a hard stop in this offline foundation.
 */
export function assertSkillsOnlyLiveActivationAllowed() {
  const err = new Error(
    `skills-only live activation is disabled (${SKILLS_ONLY_LIVE_STATUS.reason})`,
  );
  err.reason = "skills-only-live-activation-disabled";
  throw err;
}

/** Arm selection validation for the skills-only arm (runner/isolation scope). */
export function validateSkillsOnlyArmSelection({ arm, runner, isolated = false, skillsOnly = null } = {}) {
  if (!isSkillsOnlyArm(arm)) return { ok: true, applies: false };
  if (runner !== SKILLS_ONLY_RUNNER) return fail("skills-only-unsupported-runner");
  if (isolated !== true) return fail("skills-only-isolation-required");
  const validated = validateLoadedSkillsOnlyManifest(skillsOnly);
  if (!validated.ok) return validated;
  return {
    ok: true,
    applies: true,
    manifest: validated.manifest,
    sourceRoot: validated.sourceRoot,
    skillPaths: validated.skillPaths,
  };
}

function validateSkillsOnlyPiArgs(args, manifest) {
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
    return fail("skills-only-args-invalid");
  }
  const required = ["--no-extensions", "--no-skills", "--no-mcp"];
  for (const flag of required) {
    if (!args.includes(flag)) return fail("skills-only-isolation-args-incomplete");
  }
  for (const flag of ["--extension", "-e", "--mcp", "--tools", "-t", "--exclude-tools", "-xt"]) {
    if (args.includes(flag)) return fail("skills-only-forbidden-flag");
  }
  if (args.some((arg) => arg === "--no-context-files" || arg === "-nc")) {
    return fail("skills-only-context-policy-mismatch");
  }
  const allowedPaths = new Set(manifest.availableSkills.map((skill) => skillsOnlySandboxPath(skill.id)));
  const seenPaths = new Set();
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== "--skill") continue;
    const value = args[index + 1];
    if (typeof value !== "string" || !allowedPaths.has(value)) {
      return fail("skills-only-unlisted-skill-arg");
    }
    if (seenPaths.has(value)) return fail("skills-only-duplicate-skill-arg");
    seenPaths.add(value);
  }
  if (seenPaths.size !== allowedPaths.size) return fail("skills-only-manifest-exposure-incomplete");
  return { ok: true };
}

/** Validate a full Pi argv for the skills-only sandbox before wrapping it. */
export function validateSkillsOnlyModelArgs(args, manifest) {
  return validateSkillsOnlyPiArgs(args, manifest);
}

/**
 * Prove the skills-only arm has no host/user/package/project/worker surfaces
 * in the exposed argv and that the pinned manifest exposure is complete.
 */
export function assertSkillsOnlyInvocationExposure(args, manifest) {
  const result = validateSkillsOnlyPiArgs(args, manifest);
  if (!result.ok) {
    const err = new Error(`skills-only exposure rejected: ${result.reason}`);
    err.reason = result.reason;
    throw err;
  }
  return true;
}

function sanitizeCount(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function normalizedLoads(skillLoads) {
  if (!isPlainObject(skillLoads)) return { ok: true, loads: new Map() };
  const loads = new Map();
  for (const [id, rawCount] of Object.entries(skillLoads)) {
    const count = Number(rawCount);
    if (!Number.isInteger(count) || count < 0) return { ok: false, reason: "skills-only-load-count-invalid" };
    if (count === 0) continue;
    loads.set(id, count);
  }
  return { ok: true, loads };
}

/**
 * Build the skills-only evidence segment for the shared versioned envelope.
 * Available skill IDs/content digests are recorded separately from actual
 * loads and instruction overhead. An unavailable manifest is represented by
 * `availability: "unavailable"` with null fields, distinct from an available
 * manifest with zero loads.
 */
export function buildSkillsOnlyEvidence({ manifest = null, skillLoads = {}, unavailableReason = null } = {}) {
  if (!isPlainObject(manifest) || manifest.version !== SKILLS_ONLY_MANIFEST_VERSION || !Array.isArray(manifest.availableSkills)) {
    return {
      version: SKILLS_ONLY_EVIDENCE_VERSION,
      arm: SKILLS_ONLY_ARM,
      availability: "unavailable",
      reason:
        typeof unavailableReason === "string" && /^[a-z0-9-]{1,64}$/.test(unavailableReason)
          ? unavailableReason
          : "skills-only-manifest-unavailable",
      manifest: null,
      available: null,
      availableCount: null,
      loaded: null,
      loadedCount: null,
      loadEvents: null,
      exposureValid: false,
      instructionOverhead: null,
    };
  }

  const available = manifest.availableSkills
    .map((skill) => ({ id: String(skill.id), digest: String(skill.digest), instructionBytes: sanitizeCount(skill.instructionBytes) }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const availableIds = new Set(available.map((skill) => skill.id));
  const byteById = new Map(available.map((skill) => [skill.id, skill.instructionBytes ?? 0]));
  const loadsResult = normalizedLoads(skillLoads);
  if (!loadsResult.ok) {
    return {
      version: SKILLS_ONLY_EVIDENCE_VERSION,
      arm: SKILLS_ONLY_ARM,
      availability: "available",
      reason: loadsResult.reason,
      manifest: { id: manifest.id, digest: manifest.digest, version: manifest.version },
      available: available.map(({ id, digest }) => ({ id, digest })),
      availableCount: available.length,
      loaded: null,
      loadedCount: null,
      loadEvents: null,
      exposureValid: false,
      instructionOverhead: null,
    };
  }

  const loaded = [];
  let loadEvents = 0;
  let unlisted = 0;
  for (const [id, count] of [...loadsResult.loads.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!availableIds.has(id)) {
      unlisted += 1;
      continue;
    }
    loaded.push({ id, count });
    loadEvents += count;
  }
  const loadedInstructionBytes = loaded.reduce((sum, item) => sum + item.count * byteById.get(item.id), 0);
  const availableInstructionBytes = available.reduce((sum, skill) => sum + (skill.instructionBytes ?? 0), 0);
  const exposureValid = unlisted === 0;
  return {
    version: SKILLS_ONLY_EVIDENCE_VERSION,
    arm: SKILLS_ONLY_ARM,
    availability: "available",
    ...(exposureValid ? {} : { reason: "skills-only-loaded-unlisted-skill" }),
    manifest: { id: manifest.id, digest: manifest.digest, version: manifest.version },
    available: available.map(({ id, digest }) => ({ id, digest })),
    availableCount: available.length,
    loaded,
    loadedCount: loaded.length,
    loadEvents,
    exposureValid,
    instructionOverhead: {
      measurement: "bytes-and-chars-div-4",
      availableInstructionBytes,
      loadedInstructionBytes,
      estimatedTokens: Math.ceil(loadedInstructionBytes / 4),
    },
  };
}

/** Read-only classification of the skills-only evidence segment. */
export function readSkillsOnlyEvidence(value) {
  if (value === undefined || value === null) {
    return {
      present: false,
      status: "legacy-absent",
      availability: null,
      zeroLoad: null,
      verificationEligible: false,
      protocolKey: null,
    };
  }
  if (!isPlainObject(value)) {
    return {
      present: true,
      status: "invalid",
      availability: null,
      zeroLoad: null,
      verificationEligible: false,
      protocolKey: null,
    };
  }
  if (value.version !== SKILLS_ONLY_EVIDENCE_VERSION) {
    return {
      present: true,
      status: "unsupported-version",
      availability: null,
      zeroLoad: null,
      verificationEligible: false,
      protocolKey: null,
    };
  }
  if (value.arm !== SKILLS_ONLY_ARM) {
    return {
      present: true,
      status: "invalid",
      availability: null,
      zeroLoad: null,
      verificationEligible: false,
      protocolKey: null,
    };
  }
  if (value.availability === "unavailable") {
    const validUnavailable =
      value.available === null &&
      value.loaded === null &&
      value.availableCount === null &&
      typeof value.reason === "string" &&
      /^[a-z0-9-]{1,64}$/.test(value.reason);
    if (!validUnavailable) {
      return {
        present: true,
        status: "invalid",
        availability: null,
        zeroLoad: null,
        verificationEligible: false,
        protocolKey: null,
      };
    }
    return {
      present: true,
      status: "ok",
      availability: "unavailable",
      zeroLoad: null,
      verificationEligible: false,
      protocolKey: null,
      reason: value.reason,
    };
  }
  if (value.availability !== "available") {
    return {
      present: true,
      status: "invalid",
      availability: null,
      zeroLoad: null,
      verificationEligible: false,
      protocolKey: null,
    };
  }
  const manifestOk =
    isPlainObject(value.manifest) &&
    typeof value.manifest.id === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value.manifest.id) &&
    typeof value.manifest.digest === "string" &&
    SHA256_RE.test(value.manifest.digest) &&
    value.manifest.version === SKILLS_ONLY_MANIFEST_VERSION;
  const availableOk =
    Array.isArray(value.available) &&
    value.available.every(
      (skill) =>
        isPlainObject(skill) &&
        typeof skill.id === "string" &&
        SKILL_ID_RE.test(skill.id) &&
        typeof skill.digest === "string" &&
        SHA256_RE.test(skill.digest),
    ) &&
    value.availableCount === value.available.length &&
    value.available.length > 0;
  const loadedOk =
    Array.isArray(value.loaded) &&
    value.loaded.every(
      (item) =>
        isPlainObject(item) &&
        typeof item.id === "string" &&
        SKILL_ID_RE.test(item.id) &&
        Number.isInteger(item.count) &&
        item.count > 0,
    ) &&
    value.loadedCount === value.loaded.length;
  if (!manifestOk || !availableOk || !loadedOk) {
    return {
      present: true,
      status: "invalid",
      availability: null,
      zeroLoad: null,
      verificationEligible: false,
      protocolKey: null,
    };
  }
  const availableIds = new Set(value.available.map((skill) => skill.id));
  if (!value.loaded.every((item) => availableIds.has(item.id))) {
    return {
      present: true,
      status: "invalid",
      availability: null,
      zeroLoad: null,
      verificationEligible: false,
      protocolKey: null,
    };
  }
  const exposureValid = value.exposureValid === true;
  return {
    present: true,
    status: "ok",
    availability: "available",
    zeroLoad: value.loadedCount === 0,
    verificationEligible: exposureValid,
    protocolKey: `${SKILLS_ONLY_EVIDENCE_VERSION}:${value.manifest.digest}`,
  };
}

export function skillsOnlyProtocolKey(evidence) {
  return readSkillsOnlyEvidence(evidence).protocolKey;
}

export function sameSkillsOnlyProtocol(a, b) {
  const left = readSkillsOnlyEvidence(a);
  const right = readSkillsOnlyEvidence(b);
  return (
    left.status === "ok" &&
    right.status === "ok" &&
    left.availability === "available" &&
    right.availability === "available" &&
    left.protocolKey !== null &&
    left.protocolKey === right.protocolKey
  );
}

function recordProtocol(record) {
  return isPlainObject(record?.protocol) ? record.protocol : {};
}

function recordArm(record) {
  return recordProtocol(record).arm ?? record?.arm ?? null;
}

function recordRunner(record) {
  return recordProtocol(record).runner ?? record?.runner ?? null;
}

function normalizedPermissions(record) {
  const permissions = recordProtocol(record).permissions;
  if (!isPlainObject(permissions)) return null;
  const copy = { ...permissions };
  delete copy.arm;
  return JSON.stringify(Object.fromEntries(Object.entries(copy).sort(([a], [b]) => a.localeCompare(b))));
}

function normalizedSnapshot(record) {
  const snapshot = recordProtocol(record).snapshot;
  if (!isPlainObject(snapshot)) return null;
  const keys = ["fixture", "commit", "treeHash", "expectedTreeHash"];
  return JSON.stringify(keys.map((key) => snapshot[key] ?? null));
}

/**
 * Verify a matched Vanilla / skills-only pair: same pinned runner/model/task,
 * prompt, check, fixture snapshot, harness revision, context/tool/timeout
 * policy, guidance/candidate flags and environment config, with distinct arm
 * identities and result keys. Returns a fail-closed result object.
 */
export function verifyMatchedVanillaSkillsOnlyPair(vanillaRecord, skillsOnlyRecord) {
  const errors = [];
  const vanillaArm = recordArm(vanillaRecord);
  const skillsArm = recordArm(skillsOnlyRecord);
  if (vanillaArm !== "vanilla") errors.push("vanilla-arm-mismatch");
  if (skillsArm !== SKILLS_ONLY_ARM) errors.push("skills-only-arm-mismatch");
  if (recordRunner(vanillaRecord) !== SKILLS_ONLY_RUNNER || recordRunner(skillsOnlyRecord) !== SKILLS_ONLY_RUNNER) {
    errors.push("runner-mismatch");
  }
  const vp = recordProtocol(vanillaRecord);
  const sp = recordProtocol(skillsOnlyRecord);
  for (const field of ["model", "promptSha256", "checkSha256", "guidance", "candidate"]) {
    if ((vp[field] ?? null) !== (sp[field] ?? null)) errors.push(`${field}-mismatch`);
  }
  if (vanillaRecord?.cell?.task !== skillsOnlyRecord?.cell?.task) errors.push("task-mismatch");
  if (vanillaRecord?.cell?.model !== skillsOnlyRecord?.cell?.model) errors.push("cell-model-mismatch");
  if (JSON.stringify(vp.revision ?? null) !== JSON.stringify(sp.revision ?? null)) errors.push("revision-mismatch");
  if (normalizedSnapshot(vanillaRecord) === null || normalizedSnapshot(vanillaRecord) !== normalizedSnapshot(skillsOnlyRecord)) {
    errors.push("snapshot-mismatch");
  }
  if (normalizedPermissions(vanillaRecord) === null || normalizedPermissions(vanillaRecord) !== normalizedPermissions(skillsOnlyRecord)) {
    errors.push("permissions-mismatch");
  }
  if (JSON.stringify(vp.config ?? null) !== JSON.stringify(sp.config ?? null)) errors.push("config-mismatch");
  const vanillaKey = [recordRunner(vanillaRecord), vanillaArm, vp.model, vanillaRecord?.cell?.task]
    .map((part) => encodeURIComponent(String(part)))
    .join("|");
  const skillsKey = [recordRunner(skillsOnlyRecord), skillsArm, sp.model, skillsOnlyRecord?.cell?.task]
    .map((part) => encodeURIComponent(String(part)))
    .join("|");
  if (vanillaKey === skillsKey) errors.push("result-key-not-distinct");
  const unique = [...new Set(errors)];
  if (unique.length > 0) return { ok: false, reason: unique[0], errors: unique, details: {} };
  return { ok: true, reason: "matched-pair", errors: [], pair: { vanillaKey, skillsOnlyKey: skillsKey } };
}
