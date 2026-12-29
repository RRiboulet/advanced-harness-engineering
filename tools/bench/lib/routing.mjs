// Read-only Pi parent/worker model-routing preflight for bench cells.
//
// The check resolves the same effective environment, isolated agent dir, trust
// decision, and delegation role config the spawned Pi process will use, then
// verifies every enabled role either inherits or resolves to the parent model.
// It never writes or seeds config: isolated agent dirs are resolved with
// `bin/pi-agent-dir --print`, and malformed/unreadable/unresolvable inputs fail
// closed as `unknown` rather than guessing.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

async function loadRealResolverModules() {
  const attempts = [];
  const here = path.dirname(fileURLToPath(import.meta.url));
  const localRoot = path.resolve(here, "../../..");
  const primaryDelegation = "../../../.pi/extensions/orchestrator/delegation.ts";
  const primaryConfiguration = "../../../.pi/extensions/subagent/configuration.ts";
  attempts.push({ delegation: primaryDelegation, configuration: primaryConfiguration });
  // Minimal test/worktree checkouts sometimes contain only tools/bench and bin.
  // If this module was cloned from a full checkout, resolve the real resolver
  // modules from that origin checkout instead of failing to import.
  const origin = spawnSync("git", ["-C", localRoot, "config", "--get", "remote.origin.url"], {
    encoding: "utf8",
  });
  const originUrl = origin.status === 0 ? origin.stdout.trim() : "";
  if (originUrl && !originUrl.includes("://")) {
    const originRoot = path.isAbsolute(originUrl) ? originUrl : path.resolve(localRoot, originUrl);
    const delegationPath = path.join(originRoot, ".pi", "extensions", "orchestrator", "delegation.ts");
    const configurationPath = path.join(originRoot, ".pi", "extensions", "subagent", "configuration.ts");
    if (fs.existsSync(delegationPath) && fs.existsSync(configurationPath)) {
      attempts.push({
        delegation: pathToFileURL(delegationPath).href,
        configuration: pathToFileURL(configurationPath).href,
      });
    }
  }
  let lastError = null;
  for (const candidate of attempts) {
    try {
      const delegation = await import(candidate.delegation);
      const configuration = await import(candidate.configuration);
      if (typeof delegation.readDelegationConfig === "function" && typeof configuration.resolveModel === "function") {
        return {
          readDelegationConfig: delegation.readDelegationConfig,
          resolveModel: configuration.resolveModel,
        };
      }
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error("real delegation/model resolver modules unavailable");
}

const { readDelegationConfig, resolveModel } = await loadRealResolverModules();

const TRUST_REQUIRING_PROJECT_RESOURCES = [
  "settings.json",
  "mcp.json",
  "extensions",
  "skills",
  "prompts",
  "themes",
  "SYSTEM.md",
  "APPEND_SYSTEM.md",
];

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function canonical(target) {
  const abs = path.resolve(target);
  try {
    return fs.realpathSync(abs);
  } catch {
    let current = abs;
    const tail = [];
    while (!fs.existsSync(current)) {
      const parent = path.dirname(current);
      if (parent === current) break;
      tail.unshift(path.basename(current));
      current = parent;
    }
    try {
      return path.join(fs.realpathSync(current), ...tail);
    } catch {
      return abs;
    }
  }
}

function readJsonFile(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, ok: true, value: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return { exists: true, ok: true, value: parsed };
  } catch (err) {
    return {
      exists: true,
      ok: false,
      value: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function resolveIsolatedAgentDirReadOnly(projectPath, { repoRoot }) {
  const extDir = path.join(projectPath, ".pi", "extensions");
  if (!fs.existsSync(extDir)) return { ok: true, agentDir: null };
  const localScript = path.join(projectPath, "bin", "pi-agent-dir");
  const script = fs.existsSync(localScript) ? localScript : path.join(repoRoot, "bin", "pi-agent-dir");
  if (!fs.existsSync(script)) {
    return { ok: false, reason: "isolated-agent-dir-script-missing", details: { script } };
  }
  const res = spawnSync(script, ["--project", projectPath, "--print"], {
    cwd: projectPath,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.status !== 0 || typeof res.stdout !== "string" || !res.stdout.trim()) {
    return {
      ok: false,
      reason: "isolated-agent-dir-unresolved",
      details: { projectPath, error: (res.stderr || res.stdout || "").trim() || `exit ${res.status}` },
    };
  }
  return { ok: true, agentDir: res.stdout.trim() };
}

function hasTrustRequiringProjectResources(cwd) {
  const homeDir = canonical(process.env.HOME || os.homedir());
  const userAgentsSkillsDir = path.join(homeDir, ".agents", "skills");
  let currentDir = canonical(cwd);
  const configDir = path.join(currentDir, ".pi");
  if (TRUST_REQUIRING_PROJECT_RESOURCES.some((entry) => fs.existsSync(path.join(configDir, entry)))) return true;
  while (true) {
    const agentsSkillsDir = path.join(currentDir, ".agents", "skills");
    if (canonical(agentsSkillsDir) !== canonical(userAgentsSkillsDir) && fs.existsSync(agentsSkillsDir)) return true;
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) return false;
    currentDir = parentDir;
  }
}

function findNearestTrustDecision(trustData, cwd) {
  let currentDir = canonical(cwd);
  const entries = Object.entries(trustData).map(([key, value]) => [canonical(key), value]);
  while (true) {
    for (const [keyPath, value] of entries) {
      if (keyPath === currentDir && (value === true || value === false)) return value;
    }
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) return null;
    currentDir = parentDir;
  }
}

export function resolveProjectTrustReadOnly({ cwd, agentDir, projectTrustOverride, projectTrustOverrideSet = false }) {
  if (projectTrustOverrideSet) return { ok: true, trusted: Boolean(projectTrustOverride), source: "cli-override" };
  const trustRead = readJsonFile(path.join(agentDir, "trust.json"));
  if (!trustRead.ok || (trustRead.exists && !isPlainObject(trustRead.value))) {
    return {
      ok: false,
      reason: "trust-store-invalid",
      details: { trustPath: path.join(agentDir, "trust.json"), error: trustRead.error ?? "expected JSON object" },
    };
  }
  if (trustRead.exists) {
    const saved = findNearestTrustDecision(trustRead.value, cwd);
    if (saved === true || saved === false) {
      return { ok: true, trusted: saved, source: "saved-decision" };
    }
  }
  const settingsPath = path.join(agentDir, "settings.json");
  const settingsRead = readJsonFile(settingsPath);
  if (!settingsRead.ok || (settingsRead.exists && !isPlainObject(settingsRead.value))) {
    return {
      ok: false,
      reason: "agent-settings-invalid",
      details: { settingsPath, error: settingsRead.error ?? "expected JSON object" },
    };
  }
  const defaultProjectTrust = settingsRead.exists ? settingsRead.value.defaultProjectTrust : undefined;
  if (defaultProjectTrust !== undefined && !["ask", "always", "never"].includes(defaultProjectTrust)) {
    return { ok: false, reason: "agent-settings-invalid", details: { settingsPath, field: "defaultProjectTrust" } };
  }
  if (defaultProjectTrust === "always") return { ok: true, trusted: true, source: "default-always" };
  if (defaultProjectTrust === "never") return { ok: true, trusted: false, source: "default-never" };
  const requiresTrust = hasTrustRequiringProjectResources(cwd);
  return {
    ok: true,
    trusted: !requiresTrust,
    source: requiresTrust ? "default-ask-noninteractive" : "no-trust-requiring-resources",
  };
}

function parseParentModel(rawModel) {
  const raw = typeof rawModel === "string" ? rawModel.trim() : "";
  if (!raw) return null;
  const slash = raw.indexOf("/");
  if (slash > 0 && slash < raw.length - 1) {
    const provider = raw.slice(0, slash);
    const model = raw.slice(slash + 1);
    return { provider, model, identity: `${provider}/${model}`, protocolModel: raw };
  }
  return { provider: null, model: raw, identity: raw, protocolModel: raw };
}

function isRegistryDependentModelPin(explicitProvider, explicitModel) {
  if (!explicitModel) return false;
  if (!explicitProvider) {
    const separator = explicitModel.indexOf("/");
    return separator > 0 && separator < explicitModel.length - 1;
  }
  return explicitModel.startsWith(`${explicitProvider}/`);
}

function matchesExpectedRole({ provider, model, identity, parent, expectedWorkerModel }) {
  if (expectedWorkerModel) return typeof identity === "string" && identity === expectedWorkerModel;
  return parent.provider ? provider === parent.provider && model === parent.model : model === parent.model && !provider;
}

function resolveRoleWorkerRoute({ roleName, spec, parent, env, expectedWorkerModel = null }) {
  const explicitRoleProvider = !spec.inheritModel && spec.provider ? String(spec.provider).trim() : "";
  const explicitRoleModel = !spec.inheritModel && spec.model ? String(spec.model).trim() : "";
  const envProvider = typeof env.PI_SUBAGENT_PROVIDER === "string" ? env.PI_SUBAGENT_PROVIDER.trim() : "";
  const envModel = typeof env.PI_SUBAGENT_MODEL === "string" ? env.PI_SUBAGENT_MODEL.trim() : "";
  const effectiveProvider = explicitRoleProvider || envProvider;
  const effectiveModel = explicitRoleModel || envModel;
  const source = explicitRoleProvider || explicitRoleModel
    ? "role-pin"
    : envProvider || envModel
      ? "subagent-env"
      : "inherit";
  const expectedField = expectedWorkerModel ? { expectedIdentity: expectedWorkerModel } : {};

  if (source === "inherit") {
    const matches = expectedWorkerModel ? parent.identity === expectedWorkerModel : true;
    return {
      role: roleName,
      source,
      inherited: true,
      provider: parent.provider,
      model: parent.model,
      identity: parent.identity,
      status: matches ? "matched" : "mismatch",
      reason: matches ? "matched" : "worker-model-mismatch",
      ...expectedField,
    };
  }

  // Pi's resolveModel consults modelRegistry when a slash-containing explicit
  // model could be a provider-prefixed shorthand or an exact registered id.
  // Without a registry (bench preflight is offline and holds no credentials),
  // those pins are ambiguous, so fail closed instead of guessing matched.
  if (isRegistryDependentModelPin(effectiveProvider, effectiveModel)) {
    return {
      role: roleName,
      source,
      provider: effectiveProvider || null,
      model: effectiveModel || null,
      identity: [effectiveProvider, effectiveModel].filter(Boolean).join("/") || null,
      status: "unknown",
      reason: "worker-model-registry-ambiguous",
      ...expectedField,
    };
  }

  const ctx = {
    model: {
      provider: parent.provider ?? "",
      id: parent.model,
    },
  };
  let resolved;
  try {
    resolved = resolveModel(ctx, explicitRoleProvider || undefined, explicitRoleModel || undefined, env);
  } catch (err) {
    return {
      role: roleName,
      source,
      provider: effectiveProvider || null,
      model: effectiveModel || null,
      identity: [effectiveProvider, effectiveModel].filter(Boolean).join("/") || null,
      status: "unknown",
      reason: "worker-model-unresolved",
      error: err instanceof Error ? err.message : String(err),
      ...expectedField,
    };
  }
  const provider = typeof resolved.provider === "string" ? resolved.provider.trim() : "";
  const model = typeof resolved.model === "string" ? resolved.model.trim() : "";
  if (!provider || !model) {
    return {
      role: roleName,
      source,
      provider: provider || null,
      model: model || null,
      identity: null,
      status: "unknown",
      reason: "worker-model-unresolved",
      ...expectedField,
    };
  }
  const identity = `${provider}/${model}`;
  const matches = matchesExpectedRole({
    provider,
    model,
    identity,
    parent,
    expectedWorkerModel,
  });
  return {
    role: roleName,
    source,
    provider,
    model,
    identity,
    status: matches ? "matched" : "mismatch",
    reason: matches ? "matched" : "worker-model-mismatch",
    ...expectedField,
  };
}

/**
 * Evaluate effective Pi worker routing for one cell without writing anything.
 * Returns { ok, status, reason, parent, roles, ... }. `status` is one of
 * matched | mismatch | unknown | unaffected | not-applicable.
 */
export function evaluateWorkerRouting({
  projectCwd,
  parentModel,
  env,
  agentDir,
  repoRoot,
  projectTrustOverride,
  projectTrustOverrideSet = false,
  arm = "harness",
  runner = "pi",
  expectedWorkerModel = null,
}) {
  const normalizedExpectedWorkerModel =
    typeof expectedWorkerModel === "string" && expectedWorkerModel.trim()
      ? expectedWorkerModel.trim()
      : null;
  if (runner !== "pi") {
    return {
      ok: true,
      status: "not-applicable",
      reason: "non-pi-runner",
      runner,
      arm,
      parent: null,
      expectedWorkerModel: normalizedExpectedWorkerModel,
      roles: [],
      mismatchedRoles: [],
      unknownRoles: [],
    };
  }
  if (arm === "vanilla") {
    return {
      ok: true,
      status: "unaffected",
      reason: "vanilla-unaffected",
      runner,
      arm,
      parent: null,
      expectedWorkerModel: normalizedExpectedWorkerModel,
      roles: [],
      mismatchedRoles: [],
      unknownRoles: [],
    };
  }
  const parent = parseParentModel(parentModel);
  const base = {
    runner,
    arm,
    agentDir: agentDir ?? null,
    trusted: null,
    parent,
    expectedWorkerModel: normalizedExpectedWorkerModel,
    roles: [],
    mismatchedRoles: [],
    unknownRoles: [],
    warnings: [],
  };
  if (!parent) {
    return { ...base, ok: false, status: "unknown", reason: "parent-model-unresolved" };
  }
  const effectiveAgentDir =
    typeof env.PI_CODING_AGENT_DIR === "string" && env.PI_CODING_AGENT_DIR.trim()
      ? env.PI_CODING_AGENT_DIR.trim()
      : path.join(os.homedir(), ".pi", "agent");
  const trust = resolveProjectTrustReadOnly({
    cwd: projectCwd,
    agentDir: effectiveAgentDir,
    projectTrustOverride,
    projectTrustOverrideSet,
  });
  if (!trust.ok) {
    return { ...base, ok: false, status: "unknown", reason: trust.reason, details: trust.details };
  }
  const configRead = readDelegationConfig(projectCwd, {
    trusted: trust.trusted,
    env,
    agentDir: effectiveAgentDir,
  });
  const warnings = Array.isArray(configRead.warnings) ? configRead.warnings : [];
  if (warnings.length > 0) {
    return {
      ...base,
      ok: false,
      status: "unknown",
      reason: "delegation-config-invalid",
      trusted: trust.trusted,
      trustSource: trust.source,
      warnings,
      details: { warnings, configRoot: projectCwd },
    };
  }
  const roles = [];
  for (const [roleName, spec] of Object.entries(configRead.config.roles ?? {})) {
    if (!spec || spec.enabled === false) continue;
    roles.push(
      resolveRoleWorkerRoute({
        roleName,
        spec,
        parent,
        env,
        expectedWorkerModel: normalizedExpectedWorkerModel,
      }),
    );
  }
  const mismatchedRoles = roles.filter((role) => role.status === "mismatch");
  const unknownRoles = roles.filter((role) => role.status === "unknown");
  const status = mismatchedRoles.length > 0 ? "mismatch" : unknownRoles.length > 0 ? "unknown" : "matched";
  const reason =
    status === "mismatch"
      ? "worker-model-mismatch"
      : status === "unknown"
        ? "model-parity-unknown"
        : "matched";
  return {
    ...base,
    ok: status === "matched",
    status,
    reason,
    trusted: trust.trusted,
    trustSource: trust.source,
    roles,
    mismatchedRoles,
    unknownRoles,
  };
}

export function formatRouteFailureDetails(route) {
  if (!route) return "";
  const bits = [];
  if (route.reason) bits.push(`reason=${route.reason}`);
  if (route.status) bits.push(`status=${route.status}`);
  if (route.mismatchedRoles?.length > 0) {
    bits.push(`mismatchedRoles=${route.mismatchedRoles.map((role) => role.role).join(",")}`);
  }
  if (route.unknownRoles?.length > 0) {
    bits.push(`unknownRoles=${route.unknownRoles.map((role) => role.role).join(",")}`);
  }
  return bits.join("; ");
}
