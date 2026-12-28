import fs from "node:fs";
import path from "node:path";

// Parse and summarise the JSONL event stream produced by `pi --mode json`.
//
// The stream carries one session header plus session events, and every event is
// one JSON object on its own line. Only a few record types matter for a
// benchmark; the deltas (`message_update`, `toolcall_delta`, ...) are ignored on
// purpose because a run emits thousands of them and none carries a metric that
// `message_end`/`turn_end` does not.

/** Split a JSONL stream into records, keeping the line number in the error. */
export function parseJsonl(text) {
  const records = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch (err) {
      throw new Error(`invalid JSON on line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return records;
}

/**
 * Parse a stream whose last line may have been cut off by a timeout kill, or
 * which may contain stray non-JSON log lines mid-stream. Mid-stream non-JSON
 * lines are skipped with a warning so one corrupted line never wipes a cell's
 * telemetry; a cut-off last non-empty line marks `truncated: true`.
 */
export function parseJsonlTolerant(text) {
  const lines = text.split("\n");
  let lastNonEmptyIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim()) {
      lastNonEmptyIdx = i;
      break;
    }
  }

  const records = [];
  const errors = [];
  let truncated = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch (err) {
      const msg = `invalid JSON on line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`;
      errors.push(msg);
      if (i === lastNonEmptyIdx) {
        truncated = true;
      } else {
        console.warn(`bench: skipping malformed JSONL (${msg})`);
      }
    }
  }

  return {
    records,
    truncated,
    error: errors.length > 0 ? errors[0] : null,
    warnings: errors,
  };
}

const textOf = (message) => {
  if (typeof message?.content === "string") return message.content;
  return (Array.isArray(message?.content) ? message.content : [])
    .filter((block) => block?.type === "text")
    .map((block) => block.text ?? "")
    .join("");
};

function isBlockedGatePayload(customType, payload) {
  if (customType === "orchestrator-delegation-gate") return true;
  if (customType !== "orchestrator-gate") return false;
  const data =
    payload.data && typeof payload.data === "object"
      ? payload.data
      : payload.details && typeof payload.details === "object"
        ? payload.details
        : {};
  if (data.blocked === true || payload.blocked === true) return true;
  const fields = [
    data.action,
    data.verdict,
    data.decision,
    data.status,
    payload.action,
    payload.verdict,
    payload.decision,
    payload.status,
  ];
  return fields.some((value) => {
    if (typeof value !== "string") return false;
    const lower = value.trim().toLowerCase();
    return (
      lower === "continue" ||
      lower === "block" ||
      lower === "blocked" ||
      lower === "deny" ||
      lower === "denied"
    );
  });
}

function isBlockedGateRecord(record) {
  if (!record || typeof record !== "object") return false;
  if (record.type === "entry_appended") {
    return isBlockedGateRecord(record.entry);
  }
  if (record.type === "message_end") {
    const msg = record.message;
    if (!msg || typeof msg !== "object" || msg.role !== "custom") return false;
    return isBlockedGatePayload(msg.customType, msg);
  }
  if (record.type !== "custom" && record.type !== "custom_message") return false;
  return isBlockedGatePayload(record.customType, record);
}

function isDelegationBlockText(text) {
  if (!text) return false;
  const lower = text.toLowerCase();
  if (lower.includes("delegation policy")) return true;
  return lower.includes("delegation") && (lower.includes("blocked") || lower.includes("denied") || lower.includes("enforce"));
}

function parseNestedArgs(rawArgs) {
  if (rawArgs && typeof rawArgs === "object") return rawArgs;
  if (typeof rawArgs !== "string" || !rawArgs.trim()) return {};
  try {
    const parsed = JSON.parse(rawArgs);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    // Truncated JSON string from codemode details.calls (e.g. ~200 char preview).
    // Recover tasks[] roles or top-level role if present before truncation.
    const roles = [...rawArgs.matchAll(/"role"\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
    if (/"tasks"\s*:\s*\[/.test(rawArgs) && roles.length > 0) {
      return { tasks: roles.map((role) => ({ role })) };
    }
    if (roles.length > 0) {
      return { role: roles[0] };
    }
    return {};
  }
}

function getNestedCalls(message) {
  if (Array.isArray(message?.nestedCalls?.calls)) return message.nestedCalls.calls;
  if (Array.isArray(message?.nestedCalls)) return message.nestedCalls;
  if (Array.isArray(message?.details?.nestedCalls?.calls)) return message.details.nestedCalls.calls;
  if (Array.isArray(message?.details?.nestedCalls)) return message.details.nestedCalls;
  if (Array.isArray(message?.details?.calls)) return message.details.calls;
  return [];
}

function countSubagentSpawns(args, subagentSpawnsByRole) {
  const safeArgs = args && typeof args === "object" ? args : {};
  if (Array.isArray(safeArgs.tasks)) {
    let count = 0;
    for (const task of safeArgs.tasks) {
      const role =
        task && typeof task === "object" && typeof task.role === "string" && task.role.trim()
          ? task.role.trim()
          : "unspecified";
      count++;
      subagentSpawnsByRole[role] = (subagentSpawnsByRole[role] ?? 0) + 1;
    }
    return count;
  }
  const role = typeof safeArgs.role === "string" && safeArgs.role.trim() ? safeArgs.role.trim() : "unspecified";
  subagentSpawnsByRole[role] = (subagentSpawnsByRole[role] ?? 0) + 1;
  return 1;
}

/**
 * Summarise one run. Tool calls and tool results are counted from
 * `message_end` (or `message` in session JSONL files): the assistant message
 * carries the `toolCall` blocks, and the toolResult message carries
 * `durationMs`, `toolName`, `isError`, and optional `nestedCalls` / `details.calls`.
 */
export function summarizeEvents(records) {
  const toolCalls = [];
  const toolResults = [];
  const toolDurations = Object.create(null);
  let tokens = 0;
  let freshTokens = 0;
  let cachedTokens = 0;
  let outputTokens = 0;
  let cacheWriteTokens = 0;
  let cost = 0;
  let assistantMessages = 0;
  let turns = 0;
  let errors = 0;
  let aborted = false;
  let finalAnswer = "";
  let subagentSpawns = 0;
  const subagentSpawnsByRole = {};
  let subagentErrors = 0;
  let delegationBlocks = 0;
  let parentUsageObservations = 0;
  let parentObservedTotalKnown = false;
  let parentUsageTotalKnown = true;
  let parentFreshKnown = true;
  let parentCachedKnown = true;
  let parentOutputKnown = true;
  let parentCacheWriteKnown = true;
  let parentCostKnown = true;

  for (const record of records) {
    if (!record || typeof record !== "object") continue;
    if (record.type === "turn_end") {
      turns++;
      continue;
    }
    if (record.type === "agent_settled") {
      aborted = Boolean(record.aborted);
      continue;
    }
    if (isBlockedGateRecord(record)) {
      delegationBlocks++;
      continue;
    }
    if (record.type !== "message_end" && record.type !== "message") continue;

    const message = record.message;
    if (!message || typeof message !== "object") continue;

    if (message.role === "assistant") {
      assistantMessages++;
      const usage = message.usage ?? {};
      parentUsageObservations++;
      const usageNumber = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
      if (!usageNumber(usage.totalTokens)) parentUsageTotalKnown = false;
      else parentObservedTotalKnown = true;
      if (!usageNumber(usage.input)) parentFreshKnown = false;
      if (!usageNumber(usage.cacheRead)) parentCachedKnown = false;
      if (!usageNumber(usage.output)) parentOutputKnown = false;
      if (!usageNumber(usage.cacheWrite)) parentCacheWriteKnown = false;
      if (!usageNumber(usage.cost?.total)) parentCostKnown = false;
      const total = Number(usage.totalTokens ?? 0);
      if (Number.isFinite(total)) tokens += total;
      const fresh = Number(usage.input ?? 0);
      if (Number.isFinite(fresh)) freshTokens += fresh;
      const cached = Number(usage.cacheRead ?? 0);
      if (Number.isFinite(cached)) cachedTokens += cached;
      const output = Number(usage.output ?? 0);
      if (Number.isFinite(output)) outputTokens += output;
      const cacheWrite = Number(usage.cacheWrite ?? 0);
      if (Number.isFinite(cacheWrite)) cacheWriteTokens += cacheWrite;
      const totalCost = Number(usage.cost?.total ?? 0);
      if (Number.isFinite(totalCost)) cost += totalCost;

      for (const block of message.content ?? []) {
        if (block?.type === "toolCall") {
          toolCalls.push({ name: block.name, arguments: block.arguments });
          if (block.name === "subagent") {
            subagentSpawns += countSubagentSpawns(block.arguments, subagentSpawnsByRole);
          }
        }
      }
      const text = textOf(message);
      if (text.trim()) finalAnswer = text;
      continue;
    }

    if (message.role === "toolResult") {
      const durationMs = Number(message.durationMs ?? 0);
      const toolName = message.toolName ?? "unknown";
      const isError = Boolean(message.isError);
      toolResults.push({ toolName, durationMs, isError });
      toolDurations[toolName] = (toolDurations[toolName] ?? 0) + durationMs;

      let nestedDelegationBlocks = 0;
      const nestedCalls = getNestedCalls(message);
      const detailsCalls = Array.isArray(message?.details?.calls) ? message.details.calls : [];
      for (let i = 0; i < nestedCalls.length; i++) {
        const nested = nestedCalls[i];
        if (!nested || typeof nested !== "object") continue;
        const nestedName = nested.name ?? nested.tool;
        const nestedIsError =
          Boolean(nested.isError) ||
          nested.status === "error" ||
          (typeof nested.error === "string" && nested.error.length > 0);
        const nestedErrorText =
          typeof nested.error === "string"
            ? nested.error
            : typeof nested.result === "string"
              ? nested.result
              : typeof nested.output === "string"
                ? nested.output
                : "";

        if (nestedName === "subagent") {
          let rawArgs = nested.arguments ?? nested.args;
          if (rawArgs == null && detailsCalls.length > 0) {
            let fallbackCall = null;
            if (nested.id !== undefined && nested.id !== null && nested.id !== "") {
              fallbackCall = detailsCalls.find((c) => c && typeof c === "object" && c.id === nested.id) ?? null;
            } else {
              const candidate = detailsCalls[i];
              if (candidate && typeof candidate === "object" && (candidate.name ?? candidate.tool) === nestedName) {
                fallbackCall = candidate;
              }
            }
            rawArgs = fallbackCall?.arguments ?? fallbackCall?.args;
          }
          const nestedArgs = parseNestedArgs(rawArgs);
          subagentSpawns += countSubagentSpawns(nestedArgs, subagentSpawnsByRole);
          if (nestedIsError) subagentErrors++;
        }
        if (nestedIsError && isDelegationBlockText(nestedErrorText)) {
          nestedDelegationBlocks++;
        }
      }
      delegationBlocks += nestedDelegationBlocks;

      if (isError) {
        errors++;
        if (toolName === "subagent") subagentErrors++;
        if (nestedDelegationBlocks === 0 && isDelegationBlockText(textOf(message))) delegationBlocks++;
      }
    }
  }

  const toolCallsByName = Object.create(null);
  for (const call of toolCalls) toolCallsByName[call.name] = (toolCallsByName[call.name] ?? 0) + 1;

  return {
    toolCalls,
    toolCallCount: toolCalls.length,
    toolCallsByName,
    toolResults,
    toolResultCount: toolResults.length,
    toolDurations,
    toolTimeMs: toolResults.reduce((sum, result) => sum + result.durationMs, 0),
    longestToolMs: toolResults.reduce((max, result) => Math.max(max, result.durationMs), 0),
    tokens,
    freshTokens,
    cachedTokens,
    outputTokens,
    cacheWriteTokens,
    cost,
    assistantMessages,
    turns,
    errors,
    aborted,
    finalAnswer,
    orchestration: {
      subagentSpawns,
      subagentSpawnsByRole,
      subagentErrors,
      delegationBlocks,
    },
    observedModels: collectModelObservations(records),
    usageAccounting: {
      known: parentUsageObservations > 0 && parentUsageTotalKnown,
      observedTokens: parentObservedTotalKnown ? tokens : null,
      freshKnown: parentUsageObservations > 0 && parentFreshKnown,
      cachedKnown: parentUsageObservations > 0 && parentCachedKnown,
      outputKnown: parentUsageObservations > 0 && parentOutputKnown,
      cacheWriteKnown: parentUsageObservations > 0 && parentCacheWriteKnown,
      costKnown: parentUsageObservations > 0 && parentCostKnown,
      tokens: tokens,
      freshTokens: freshTokens,
      cachedTokens: cachedTokens,
      outputTokens: outputTokens,
      cacheWriteTokens: cacheWriteTokens,
      cost: cost,
    },
  };
}

function sessionIdFromFilename(filePath) {
  const base = path.basename(filePath, ".jsonl");
  const idx = base.indexOf("_");
  if (idx !== -1 && idx + 1 < base.length) {
    return base.slice(idx + 1);
  }
  return null;
}

function extractSessionIdFromRecords(records, filePath) {
  for (const record of records) {
    if (record && typeof record === "object" && record.type === "session" && typeof record.id === "string" && record.id.trim()) {
      return record.id.trim();
    }
  }
  return sessionIdFromFilename(filePath);
}

/**
 * Read the parent session ID from the parent session JSONL under `sessionDir`
 * (checks first `type: "session"` record's `id`, falling back to filename suffix `_<id>.jsonl`).
 */
export function extractSessionIdFromDir(sessionDir) {
  if (!sessionDir || !fs.existsSync(sessionDir)) return null;
  let entries;
  try {
    entries = fs.readdirSync(sessionDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl") && entry.name !== "stream.jsonl")
    .map((entry) => entry.name)
    .sort();
  for (const name of files) {
    const filePath = path.join(sessionDir, name);
    try {
      const content = fs.readFileSync(filePath, "utf8");
      const { records } = parseJsonlTolerant(content);
      const id = extractSessionIdFromRecords(records, filePath);
      if (id) return id;
    } catch {
      const id = sessionIdFromFilename(filePath);
      if (id) return id;
    }
  }
  return null;
}

/**
 * Read all non-session entry IDs from session JSONL files under `sessionDir`
 * (ignoring `stream.jsonl`). Used to deduplicate copied parent turns in
 * fork-mode child/grandchild sessions.
 */
export function extractRecordIdsFromDir(sessionDir) {
  const ids = new Set();
  if (!sessionDir || !fs.existsSync(sessionDir)) return ids;
  let entries;
  try {
    entries = fs.readdirSync(sessionDir, { withFileTypes: true });
  } catch {
    return ids;
  }
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl") && entry.name !== "stream.jsonl")
    .map((entry) => entry.name)
    .sort();
  for (const name of files) {
    const filePath = path.join(sessionDir, name);
    try {
      const content = fs.readFileSync(filePath, "utf8");
      const { records } = parseJsonlTolerant(content);
      for (const record of records) {
        if (!record || typeof record !== "object" || record.type === "session") continue;
        if (typeof record.id === "string" && record.id.trim()) {
          ids.add(record.id.trim());
        }
      }
    } catch {
      // ignore unreadable files
    }
  }
  return ids;
}



// --- wave21-03: captured actual model identities and parent/worker accounting ---

function cleanIdentityText(value, max) {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.slice(0, max);
}

export function normalizeModelIdentity(provider, model) {
  const p = cleanIdentityText(provider, 120);
  const m = cleanIdentityText(model, 200);
  if (!p || !m) return null;
  return { provider: p, model: m, identity: `${p}/${m}` };
}

function buildModelObservations(details) {
  const unique = new Map();
  for (const detail of details) {
    if (!detail?.identity) continue;
    if (!unique.has(detail.identity)) {
      unique.set(detail.identity, { provider: detail.provider, model: detail.model, identity: detail.identity });
    }
  }
  const list = [...unique.values()];
  const identities = list.map((detail) => detail.identity);
  const primary = list.length === 1 ? list[0] : null;
  return {
    identities,
    details: list,
    primary,
    provider: primary?.provider ?? null,
    model: primary?.model ?? null,
    identity: primary?.identity ?? null,
    observed: list.length > 0,
    mixed: list.length > 1,
  };
}

function addModelObservation(details, provider, model) {
  const identity = normalizeModelIdentity(provider, model);
  if (!identity) return;
  if (!details.some((entry) => entry.identity === identity.identity)) details.push(identity);
}

export function collectModelObservations(records) {
  const details = [];
  for (const record of records) {
    if (!record || typeof record !== "object") continue;
    if (record.type === "model_change") {
      addModelObservation(details, record.provider, record.modelId ?? record.model);
      continue;
    }
    if (record.type === "message_end" || record.type === "message") {
      const message = record.message;
      if (!message || typeof message !== "object" || message.role !== "assistant") continue;
      addModelObservation(details, message.provider ?? record.provider, message.model ?? message.modelId ?? record.model);
    }
  }
  return buildModelObservations(details);
}

export function readSessionDirRecords(sessionDir) {
  const records = [];
  let malformed = false;
  let truncated = false;
  let missing = false;
  let unavailable = false;
  let unreadableFiles = 0;
  const readErrors = [];
  if (!sessionDir || !fs.existsSync(sessionDir)) {
    return { records, malformed, truncated, missing: true, unavailable: true, unreadableFiles, readErrors: ["session-dir-missing"] };
  }
  let entries;
  try {
    entries = fs.readdirSync(sessionDir, { withFileTypes: true });
  } catch {
    return { records, malformed, truncated, missing: false, unavailable: true, unreadableFiles, readErrors: ["session-dir-unreadable"] };
  }
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl") && entry.name !== "stream.jsonl")
    .map((entry) => entry.name)
    .sort();
  if (files.length === 0) {
    return { records, malformed, truncated, missing: true, unavailable: true, unreadableFiles, readErrors: ["session-dir-empty"] };
  }
  for (const name of files) {
    const filePath = path.join(sessionDir, name);
    try {
      const parsed = parseJsonlTolerant(fs.readFileSync(filePath, "utf8"));
      records.push(...parsed.records);
      if (parsed.error || parsed.warnings.length > 0) malformed = true;
      if (parsed.truncated) truncated = true;
    } catch {
      malformed = true;
      unreadableFiles++;
      readErrors.push("session-file-unreadable");
    }
  }
  return { records, malformed, truncated, missing, unavailable, unreadableFiles, readErrors };
}

function finiteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function readUsageObject(usage) {
  const u = usage && typeof usage === "object" ? usage : {};
  const totalKnown = finiteNonNegative(u.totalTokens);
  const costKnown = finiteNonNegative(u.cost?.total);
  return {
    totalTokens: totalKnown ? u.totalTokens : null,
    freshTokens: finiteNonNegative(u.input) ? u.input : null,
    cachedTokens: finiteNonNegative(u.cacheRead) ? u.cacheRead : null,
    outputTokens: finiteNonNegative(u.output) ? u.output : null,
    cacheWriteTokens: finiteNonNegative(u.cacheWrite) ? u.cacheWrite : null,
    cost: costKnown ? u.cost.total : null,
    known: totalKnown,
  };
}

function workerIdFromNote(note) {
  if (typeof note !== "string") return null;
  const match = note.match(/\(([^()]+)\)\s*$/);
  return match && match[1].trim() ? match[1].trim() : null;
}

function roleFromNote(note) {
  if (typeof note !== "string") return null;
  const idx = note.lastIndexOf("(");
  const prefix = (idx === -1 ? note : note.slice(0, idx)).trim();
  return prefix || null;
}

function readBriefRole(runDir) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(runDir, "brief.json"), "utf8"));
    const role = value?.roleId ?? value?.role;
    return typeof role === "string" && role.trim() ? role.trim() : null;
  } catch {
    return null;
  }
}

function emptyParentModels() {
  return buildModelObservations([]);
}

function mergeParentModels(parts) {
  const details = [];
  for (const part of parts) {
    const models = part?.parentSessionModels;
    if (!models || typeof models !== "object") continue;
    if (Array.isArray(models.details)) {
      for (const detail of models.details) {
        if (detail?.identity) addModelObservation(details, detail.provider, detail.model);
      }
    }
    if (Array.isArray(models.identities)) {
      for (const identity of models.identities) {
        if (typeof identity !== "string") continue;
        const slash = identity.indexOf("/");
        if (slash > 0) addModelObservation(details, identity.slice(0, slash), identity.slice(slash + 1));
      }
    }
  }
  return buildModelObservations(details);
}

/**
 * Scan child session paths for actual per-worker provider/model, token breakdown,
 * tool calls, errors, and completion flags. Never falls back to the protocol model.
 */
export function collectSubagentAccounting({ parentSessionId, agentDir, parentEntryIds, parentSessionDir }) {
  const captureIssues = [];
  const addCaptureIssue = (issue) => {
    if (typeof issue === "string" && issue && !captureIssues.includes(issue)) captureIssues.push(issue);
  };
  const parentData = parentSessionDir
    ? readSessionDirRecords(parentSessionDir)
    : { records: [], malformed: false, truncated: false, missing: false, unavailable: false, unreadableFiles: 0, readErrors: [] };
  const parentSessionModels = collectModelObservations(parentData.records);
  const parentTraceAvailable = parentSessionDir ? !parentData.unavailable : null;
  if (parentSessionDir) {
    if (parentData.unavailable) addCaptureIssue(parentData.missing ? "parent-session-unavailable" : "parent-session-unreadable");
    if (parentData.malformed) addCaptureIssue("parent-session-malformed");
    if (parentData.truncated) addCaptureIssue("parent-session-truncated");
    if (parentData.unreadableFiles > 0) addCaptureIssue("parent-session-file-unreadable");
  }
  const parentSessionMalformed = Boolean(parentData.malformed || parentData.truncated);
  const parentUsageById = new Map();
  let usageIndex = 0;
  for (const record of parentData.records) {
    if (!record || typeof record !== "object") continue;
    if (record.type !== "usage" || record.kind !== "subagent") continue;
    const id = workerIdFromNote(record.note) ?? (typeof record.workerId === "string" ? record.workerId.trim() : null);
    const role = roleFromNote(record.note);
    const identity = normalizeModelIdentity(record.provider, record.model) ?? normalizeModelIdentity(record.usage?.provider, record.usage?.model);
    const tokens = readUsageObject(record.usage);
    const key = id ?? `usage-record-${usageIndex + 1}`;
    usageIndex++;
    if (parentUsageById.has(key)) continue;
    parentUsageById.set(key, { id, role, identity, tokens });
  }

  const makeMissingWorker = ({ id = null, role = null, parentWorkerId = null, malformed = false, truncated = false, unreadable = false } = {}) => ({
    id,
    role,
    parentWorkerId,
    provider: null,
    model: null,
    identity: null,
    identities: [],
    mixedModel: false,
    tokens: {
      totalTokens: null,
      freshTokens: null,
      cachedTokens: null,
      outputTokens: null,
      cacheWriteTokens: null,
      cost: null,
      known: false,
      observedTotalTokens: null,
    },
    tokensKnown: false,
    toolCalls: null,
    toolCallsByName: null,
    errors: null,
    malformed,
    truncated,
    missingSession: true,
    source: "missing",
    modelSource: null,
    ...(unreadable ? { unreadable: true } : {}),
  });

  const makeZero = () => ({
    subagentTokens: 0,
    subagentCost: 0,
    subagentSessionCount: 0,
    workers: [],
    parentSessionModels,
    parentSessionMalformed,
    parentTraceAvailable,
    captureComplete: false,
    captureIssues: [...captureIssues],
  });
  if (!parentSessionId || !agentDir) {
    if (!parentSessionId) addCaptureIssue("parent-session-id-missing");
    if (!agentDir) addCaptureIssue("agent-dir-missing");
    return makeZero();
  }
  let agentDirAvailable = false;
  try {
    if (!fs.statSync(agentDir).isDirectory()) {
      addCaptureIssue("agent-dir-unavailable");
    } else {
      fs.accessSync(agentDir, fs.constants.R_OK | fs.constants.X_OK);
      agentDirAvailable = true;
    }
  } catch {
    addCaptureIssue(fs.existsSync(agentDir) ? "agent-dir-unreadable" : "agent-dir-unavailable");
  }
  if (!agentDirAvailable) return makeZero();

  let subagentTokens = 0;
  let subagentCost = 0;
  let subagentSessionCount = 0;
  const workers = [];
  const queue = [parentSessionId];
  const visitedSessionIds = new Set();
  const seenFiles = new Set();
  const seenRecordIds = new Set();
  if (parentEntryIds) {
    for (const id of parentEntryIds) {
      if (typeof id === "string" && id.trim()) seenRecordIds.add(id.trim());
    }
  }
  if (parentSessionDir) {
    for (const id of extractRecordIdsFromDir(parentSessionDir)) {
      seenRecordIds.add(id);
    }
  }

  while (queue.length > 0) {
    const sessionId = queue.shift();
    if (!sessionId || visitedSessionIds.has(sessionId)) continue;
    visitedSessionIds.add(sessionId);

    const sessionSubagentsDir = path.join(agentDir, "subagents", sessionId);
    if (!fs.existsSync(sessionSubagentsDir)) continue;

    let runEntries;
    try {
      runEntries = fs.readdirSync(sessionSubagentsDir, { withFileTypes: true });
    } catch {
      addCaptureIssue("subagent-dir-unreadable");
      continue;
    }

    for (const runEntry of runEntries) {
      if (!runEntry.isDirectory()) continue;
      const runDir = path.join(sessionSubagentsDir, runEntry.name);
      const runSessionDir = path.join(runDir, "session");
      const briefRole = readBriefRole(runDir);
      if (!fs.existsSync(runSessionDir)) {
        addCaptureIssue("worker-session-unavailable");
        workers.push(makeMissingWorker({ role: briefRole }));
        continue;
      }

      let sessionFiles;
      try {
        sessionFiles = fs.readdirSync(runSessionDir, { withFileTypes: true });
      } catch {
        addCaptureIssue("worker-session-unreadable");
        workers.push(makeMissingWorker({ role: briefRole, unreadable: true }));
        continue;
      }
      let runHadSessionFile = false;

      for (const fileEntry of sessionFiles) {
        if (!fileEntry.isFile() || !fileEntry.name.endsWith(".jsonl") || fileEntry.name === "stream.jsonl") {
          continue;
        }
        runHadSessionFile = true;
        const filePath = path.join(runSessionDir, fileEntry.name);
        let canonicalPath;
        try {
          canonicalPath = fs.realpathSync(filePath);
        } catch {
          canonicalPath = path.resolve(filePath);
        }
        if (seenFiles.has(canonicalPath)) continue;
        seenFiles.add(canonicalPath);

        let parsed;
        try {
          parsed = parseJsonlTolerant(fs.readFileSync(filePath, "utf8"));
        } catch {
          addCaptureIssue("worker-session-unreadable");
          workers.push(makeMissingWorker({ id: sessionIdFromFilename(filePath), role: briefRole, unreadable: true }));
          continue;
        }
        const records = parsed.records;
        subagentSessionCount++;

        const childSessionId = extractSessionIdFromRecords(records, filePath);
        if (childSessionId && !visitedSessionIds.has(childSessionId)) {
          queue.push(childSessionId);
        }

        const modelDetails = [];
        let sawAssistant = false;
        let sawTokenObservation = false;
        let allTotalKnown = true;
        let allFreshKnown = true;
        let allCachedKnown = true;
        let allOutputKnown = true;
        let allCacheWriteKnown = true;
        let allCostKnown = true;
        let workerTokens = 0;
        let workerFresh = 0;
        let workerCached = 0;
        let workerOutput = 0;
        let workerCacheWrite = 0;
        let workerCost = 0;
        let toolCalls = 0;
        const toolCallsByName = Object.create(null);
        let errors = 0;

        for (const record of records) {
          if (!record || typeof record !== "object" || record.type === "session") continue;
          const recordId = typeof record.id === "string" && record.id.trim() ? record.id.trim() : null;
          if (recordId) {
            if (seenRecordIds.has(recordId)) continue;
            seenRecordIds.add(recordId);
          }

          if (record.type === "model_change") {
            addModelObservation(modelDetails, record.provider, record.modelId ?? record.model);
            continue;
          }
          if (record.type !== "message_end" && record.type !== "message") continue;
          const message = record.message;
          if (!message || typeof message !== "object") continue;

          if (message.role === "assistant") {
            sawAssistant = true;
            addModelObservation(modelDetails, message.provider ?? record.provider, message.model ?? message.modelId ?? record.model);
            const usage = message.usage ?? {};
            if (!finiteNonNegative(usage.totalTokens)) allTotalKnown = false;
            else sawTokenObservation = true;
            if (!finiteNonNegative(usage.input)) allFreshKnown = false;
            if (!finiteNonNegative(usage.cacheRead)) allCachedKnown = false;
            if (!finiteNonNegative(usage.output)) allOutputKnown = false;
            if (!finiteNonNegative(usage.cacheWrite)) allCacheWriteKnown = false;
            if (!finiteNonNegative(usage.cost?.total)) allCostKnown = false;

            const total = Number(usage.totalTokens ?? 0);
            if (Number.isFinite(total)) {
              workerTokens += total;
              subagentTokens += total;
            }
            const fresh = Number(usage.input ?? 0);
            if (Number.isFinite(fresh)) workerFresh += fresh;
            const cached = Number(usage.cacheRead ?? 0);
            if (Number.isFinite(cached)) workerCached += cached;
            const output = Number(usage.output ?? 0);
            if (Number.isFinite(output)) workerOutput += output;
            const cacheWrite = Number(usage.cacheWrite ?? 0);
            if (Number.isFinite(cacheWrite)) workerCacheWrite += cacheWrite;
            const totalCost = Number(usage.cost?.total ?? 0);
            if (Number.isFinite(totalCost)) {
              workerCost += totalCost;
              subagentCost += totalCost;
            }

            for (const block of message.content ?? []) {
              if (block?.type === "toolCall") {
                toolCalls++;
                const name = typeof block.name === "string" && block.name ? block.name : "unknown";
                toolCallsByName[name] = (toolCallsByName[name] ?? 0) + 1;
              }
            }
          } else if (message.role === "toolResult") {
            if (message.isError) errors++;
          }
        }

        const malformed = parsed.warnings.length > 0;
        const truncated = parsed.truncated;
        if (malformed) addCaptureIssue("worker-session-malformed");
        if (truncated) addCaptureIssue("worker-session-truncated");
        if (!sawAssistant) addCaptureIssue("worker-session-empty");
        const complete = !malformed && !truncated;
        const models = buildModelObservations(modelDetails);
        const tokensKnown = sawAssistant && allTotalKnown && complete;
        const worker = {
          id: childSessionId,
          role: briefRole,
          parentWorkerId: sessionId === parentSessionId ? null : sessionId,
          provider: models.provider,
          model: models.model,
          identity: models.identity,
          identities: models.identities,
          mixedModel: models.mixed,
          tokens: {
            totalTokens: tokensKnown ? workerTokens : null,
            freshTokens: tokensKnown && allFreshKnown ? workerFresh : null,
            cachedTokens: tokensKnown && allCachedKnown ? workerCached : null,
            outputTokens: tokensKnown && allOutputKnown ? workerOutput : null,
            cacheWriteTokens: tokensKnown && allCacheWriteKnown ? workerCacheWrite : null,
            cost: tokensKnown && allCostKnown ? workerCost : null,
            known: tokensKnown,
            observedTotalTokens: sawTokenObservation ? workerTokens : null,
          },
          tokensKnown,
          toolCalls: complete ? toolCalls : null,
          toolCallsByName: complete ? toolCallsByName : null,
          errors: complete ? errors : null,
          malformed,
          truncated,
          missingSession: false,
          source: "child-session",
        };
        workers.push(worker);
      }
      if (!runHadSessionFile) {
        addCaptureIssue("worker-session-empty");
        workers.push(makeMissingWorker({ role: briefRole }));
      }
    }
  }

  // Supplement workers with parent-session usage records when child traces are absent
  // or incomplete. Child traces win for tokens/tools/errors; usage records fill models
  // and mark a missing child session explicitly instead of inventing one.
  const workersById = new Map();
  for (const worker of workers) {
    if (worker.id && !workersById.has(worker.id)) workersById.set(worker.id, worker);
  }
  for (const [key, usage] of parentUsageById) {
    const matched = usage.id ? workersById.get(usage.id) : null;
    if (matched) {
      if (!matched.role && usage.role) matched.role = usage.role;
      if (!matched.identity && usage.identity) {
        matched.provider = usage.identity.provider;
        matched.model = usage.identity.model;
        matched.identity = usage.identity.identity;
        matched.identities = [usage.identity.identity];
        matched.modelSource = "parent-usage";
      }
      if (!matched.tokensKnown && usage.tokens.known) {
        matched.tokens = { ...usage.tokens, observedTotalTokens: usage.tokens.totalTokens };
        matched.tokensKnown = true;
        matched.tokensFromUsageRecord = true;
      }
      continue;
    }
    const identity = usage.identity;
    workers.push({
      id: usage.id ?? key,
      role: usage.role,
      parentWorkerId: null,
      provider: identity?.provider ?? null,
      model: identity?.model ?? null,
      identity: identity?.identity ?? null,
      identities: identity ? [identity.identity] : [],
      mixedModel: false,
      tokens: { ...usage.tokens, observedTotalTokens: usage.tokens.totalTokens },
      tokensKnown: Boolean(usage.tokens.known),
      toolCalls: null,
      toolCallsByName: null,
      errors: null,
      malformed: false,
      truncated: false,
      missingSession: true,
      source: "parent-usage",
      modelSource: identity ? "parent-usage" : null,
    });
  }

  if (workers.some((worker) => worker.missingSession || worker.source === "missing")) addCaptureIssue("worker-session-missing");
  const workersComplete = workers.every(
    (worker) => !worker.missingSession && worker.source !== "missing" && !worker.malformed && !worker.truncated && worker.unreadable !== true,
  );
  return {
    subagentTokens,
    subagentCost,
    subagentSessionCount,
    workers,
    parentSessionModels,
    parentSessionMalformed,
    parentTraceAvailable,
    captureComplete: captureIssues.length === 0 && workersComplete && agentDirAvailable,
    captureIssues: [...captureIssues],
  };
}

export function mergeSubagentAccounting(parts) {
  const merged = {
    subagentTokens: 0,
    subagentCost: 0,
    subagentSessionCount: 0,
    workers: [],
    parentSessionModels: emptyParentModels(),
    parentSessionMalformed: false,
    parentTraceAvailable: null,
    captureIssues: [],
  };
  const workerMap = new Map();
  let anonIndex = 0;
  let anyExplicitCapture = false;
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    merged.subagentTokens += finiteNonNegative(part.subagentTokens) ? part.subagentTokens : 0;
    merged.subagentCost += Number.isFinite(part.subagentCost) ? part.subagentCost : 0;
    merged.subagentSessionCount += finiteNonNegative(part.subagentSessionCount) ? part.subagentSessionCount : 0;
    if (part.parentSessionMalformed) merged.parentSessionMalformed = true;
    if (typeof part.captureComplete === "boolean") anyExplicitCapture = true;
    if (part.parentTraceAvailable === true && merged.parentTraceAvailable !== false) merged.parentTraceAvailable = true;
    if (part.parentTraceAvailable === false) merged.parentTraceAvailable = false;
    for (const issue of Array.isArray(part.captureIssues) ? part.captureIssues : []) {
      if (typeof issue === "string" && issue && !merged.captureIssues.includes(issue)) merged.captureIssues.push(issue);
    }
    for (const worker of Array.isArray(part.workers) ? part.workers : []) {
      if (!worker || typeof worker !== "object") continue;
      const key = worker.id ? String(worker.id) : `anon:${anonIndex++}`;
      const existing = workerMap.get(key);
      if (!existing) {
        workerMap.set(key, { ...worker });
      } else if (existing.source !== "child-session" && worker.source === "child-session") {
        const replacement = { ...worker };
        if (!replacement.role && existing.role) replacement.role = existing.role;
        if (!replacement.identity && existing.identity) {
          replacement.provider = existing.provider;
          replacement.model = existing.model;
          replacement.identity = existing.identity;
          replacement.identities = Array.isArray(existing.identities) ? [...existing.identities] : [existing.identity];
          replacement.modelSource = existing.modelSource ?? "parent-usage";
        }
        if (!replacement.tokensKnown && existing.tokensKnown) {
          replacement.tokens = { ...existing.tokens };
          replacement.tokensKnown = true;
          replacement.tokensFromUsageRecord = true;
        }
        workerMap.set(key, replacement);
      } else if (!existing.identity && worker.identity) {
        const combined = { ...existing, ...worker, source: existing.source, tokens: existing.tokens };
        workerMap.set(key, combined);
      }
    }
  }
  merged.workers = [...workerMap.values()];
  merged.parentSessionModels = mergeParentModels(parts.map((part) => ({ parentSessionModels: part?.parentSessionModels })));
  if (anyExplicitCapture) {
    const allPartsComplete = parts.every(
      (part) => !part || typeof part !== "object" || typeof part.captureComplete !== "boolean" || part.captureComplete === true,
    );
    const workersComplete = merged.workers.every(
      (worker) => !worker.missingSession && worker.source !== "missing" && !worker.malformed && !worker.truncated && worker.unreadable !== true,
    );
    merged.captureComplete =
      allPartsComplete &&
      merged.parentTraceAvailable !== false &&
      !merged.parentSessionMalformed &&
      workersComplete &&
      merged.captureIssues.length === 0;
  }
  return merged;
}

function protocolMatchesIdentity(protocolModel, identity) {
  if (typeof protocolModel !== "string" || !protocolModel.trim()) return null;
  if (typeof identity !== "string" || !identity.trim()) return null;
  const protocol = protocolModel.trim();
  if (protocol === identity) return true;
  if (!protocol.includes("/")) {
    const slash = identity.indexOf("/");
    const model = slash === -1 ? identity : identity.slice(slash + 1);
    return protocol === model;
  }
  return false;
}

function identitiesOf(entry) {
  if (!entry || typeof entry !== "object") return [];
  if (Array.isArray(entry.identities)) {
    return entry.identities.filter((value) => typeof value === "string" && value.trim());
  }
  const single = normalizeModelIdentity(entry.provider ?? entry.providerId, entry.model ?? entry.modelId);
  return single ? [single.identity] : [];
}

export function evaluateModelVerification(accounting, protocolModelOverride) {
  if (!accounting || typeof accounting !== "object") {
    return {
      status: "legacy-missing",
      verified: false,
      sameModelVerified: false,
      parentIdentity: null,
      workerIdentities: [],
      identities: [],
      protocolModel: typeof protocolModelOverride === "string" ? protocolModelOverride : null,
      protocolMatch: null,
      expectedWorkers: null,
      capturedWorkers: 0,
      missingWorkers: 0,
      unknownWorkers: 0,
      mismatchFlags: ["legacy-missing-accounting"],
      reasons: ["legacy-missing-accounting"],
    };
  }
  const protocolModel =
    typeof protocolModelOverride === "string"
      ? protocolModelOverride
      : typeof accounting.protocolModel === "string"
        ? accounting.protocolModel
        : null;
  const parent = accounting.parent && typeof accounting.parent === "object" ? accounting.parent : null;
  const workers = Array.isArray(accounting.workers) ? accounting.workers.filter((entry) => entry && typeof entry === "object") : [];
  const flags = [];
  const addFlag = (flag) => {
    if (!flags.includes(flag)) flags.push(flag);
  };

  const parentIdentities = identitiesOf(parent);
  let parentIdentity = null;
  if (!parent || parentIdentities.length === 0) {
    addFlag("parent-model-missing");
  } else if (parentIdentities.length > 1 || parent.mixed === true || parent.mixedModel === true) {
    addFlag("parent-model-mixed");
  } else {
    parentIdentity = parentIdentities[0];
  }

  let missingWorkers = 0;
  let unknownWorkers = 0;
  const workerIdentities = [];
  for (const worker of workers) {
    const identities = identitiesOf(worker);
    const missingSession = worker.missingSession === true || worker.source === "missing";
    if (missingSession) {
      missingWorkers++;
      addFlag("worker-session-missing");
    } else if (worker.malformed === true || worker.truncated === true) {
      addFlag("worker-malformed");
    }
    if (identities.length === 0) {
      unknownWorkers++;
      addFlag("worker-model-missing");
      workerIdentities.push(null);
      continue;
    }
    if (identities.length > 1 || worker.mixed === true || worker.mixedModel === true) {
      addFlag("worker-model-mixed");
      workerIdentities.push(null);
      unknownWorkers++;
      continue;
    }
    const identity = identities[0];
    workerIdentities.push(identity);
    if (parentIdentity && identity !== parentIdentity) addFlag("worker-vs-parent-mismatch");
    if (protocolModel && protocolMatchesIdentity(protocolModel, identity) === false) addFlag("protocol-vs-worker-mismatch");
  }
  if (parentIdentity && workers.some((worker) => identitiesOf(worker).some((identity) => identity !== parentIdentity))) {
    addFlag("worker-vs-parent-mismatch");
  }
  if (parentIdentity && protocolModel && protocolMatchesIdentity(protocolModel, parentIdentity) === false) {
    addFlag("protocol-vs-parent-mismatch");
  }
  if (accounting.captureComplete === false) addFlag("capture-incomplete");
  if (accounting.workerCountMismatch === true) addFlag("worker-count-mismatch");
  if (accounting.tokens?.known !== true) addFlag("usage-unknown");

  const hasMixed = flags.some((flag) =>
    ["parent-model-mixed", "worker-model-mixed", "worker-vs-parent-mismatch", "mixed-worker-models"].includes(flag),
  );
  const hasMissing = flags.includes("worker-session-missing");
  const hasUnknown = flags.some((flag) =>
    [
      "parent-model-missing",
      "worker-model-missing",
      "capture-incomplete",
      "worker-malformed",
      "usage-unknown",
      "worker-count-mismatch",
    ].includes(flag),
  );
  const hasProtocolMismatch = flags.some((flag) => flag.startsWith("protocol-vs-"));
  const status = hasMixed ? "mixed" : hasMissing ? "missing" : hasUnknown ? "unknown" : hasProtocolMismatch ? "mismatch" : "verified-match";
  const verified = status === "verified-match" && flags.length === 0;
  const identities = [];
  if (parentIdentity) identities.push(parentIdentity);
  for (const identity of workerIdentities) {
    if (identity && !identities.includes(identity)) identities.push(identity);
  }
  const expectedWorkers = finiteNonNegative(accounting.expectedWorkers) ? accounting.expectedWorkers : workers.length;
  return {
    status,
    verified,
    sameModelVerified: verified,
    parentIdentity,
    workerIdentities,
    identities,
    protocolModel,
    protocolMatch: parentIdentity ? protocolMatchesIdentity(protocolModel, parentIdentity) : null,
    expectedWorkers,
    capturedWorkers: workers.length,
    missingWorkers,
    unknownWorkers,
    mismatchFlags: flags,
    reasons: flags,
  };
}

const MISSING_WORKER_TOKENS = Object.freeze({
  totalTokens: null,
  freshTokens: null,
  cachedTokens: null,
  outputTokens: null,
  cacheWriteTokens: null,
  cost: null,
  known: false,
  observedTotalTokens: null,
});

export function buildCellAccounting({ protocolModel = null, summary = {}, subagentAccounting = {}, captureComplete = true }) {
  const workerInputs = Array.isArray(subagentAccounting?.workers) ? subagentAccounting.workers : [];
  const expectedFromSummary = finiteNonNegative(summary?.orchestration?.subagentSpawns)
    ? Math.trunc(summary.orchestration.subagentSpawns)
    : 0;
  const hasCaptureMetadata = typeof subagentAccounting?.captureComplete === "boolean";
  const workerCaptureComplete = hasCaptureMetadata ? subagentAccounting.captureComplete === true : true;
  const captureIssues = Array.isArray(subagentAccounting?.captureIssues)
    ? subagentAccounting.captureIssues.filter((issue) => typeof issue === "string" && issue)
    : [];

  const parentModels = mergeParentModels([{ parentSessionModels: summary?.observedModels }, { parentSessionModels: subagentAccounting?.parentSessionModels }]);
  let parentProvider = parentModels.provider;
  let parentModel = parentModels.model;
  let parentIdentity = parentModels.identity;
  if (parentModels.mixed) {
    parentProvider = null;
    parentModel = null;
    parentIdentity = null;
  }
  const parentTokensKnown = summary?.usageAccounting?.known === true && captureComplete;
  const usageAccounting = summary?.usageAccounting && typeof summary.usageAccounting === "object" ? summary.usageAccounting : null;
  const observedParentTokens =
    usageAccounting && Object.prototype.hasOwnProperty.call(usageAccounting, "observedTokens")
      ? finiteNonNegative(usageAccounting.observedTokens)
        ? usageAccounting.observedTokens
        : null
      : parentTokensKnown && finiteNonNegative(summary?.tokens)
        ? summary.tokens
        : null;
  const parentTokens = {
    totalTokens: parentTokensKnown && finiteNonNegative(summary?.tokens) ? summary.tokens : null,
    freshTokens: parentTokensKnown && summary?.usageAccounting?.freshKnown === true ? summary.freshTokens : null,
    cachedTokens: parentTokensKnown && summary?.usageAccounting?.cachedKnown === true ? summary.cachedTokens : null,
    outputTokens: parentTokensKnown && summary?.usageAccounting?.outputKnown === true ? summary.outputTokens : null,
    cacheWriteTokens: parentTokensKnown && summary?.usageAccounting?.cacheWriteKnown === true ? summary.cacheWriteTokens : null,
    cost: parentTokensKnown && summary?.usageAccounting?.costKnown === true ? summary.cost : null,
    known: parentTokensKnown,
    observedTotalTokens: observedParentTokens,
  };
  const parent = {
    provider: parentProvider,
    model: parentModel,
    identity: parentIdentity,
    identities: parentModels.identities,
    mixed: parentModels.mixed,
    tokens: parentTokens,
    tokensKnown: parentTokensKnown,
    toolCalls: captureComplete && finiteNonNegative(summary?.toolCallCount) ? summary.toolCallCount : null,
    toolCallsByName: captureComplete && summary?.toolCallsByName && typeof summary.toolCallsByName === "object" ? { ...summary.toolCallsByName } : null,
    errors: captureComplete && finiteNonNegative(summary?.errors) ? summary.errors : null,
  };

  const workers = [];
  const normalizeWorker = (worker) => {
    const provider = cleanIdentityText(worker.provider, 120);
    const model = cleanIdentityText(worker.model, 200);
    const identity = provider && model ? `${provider}/${model}` : worker.identity ?? null;
    const rawIdentities = Array.isArray(worker.identities)
      ? worker.identities.filter((value) => typeof value === "string" && value.trim())
      : identity
        ? [identity]
        : [];
    const identities = rawIdentities.length > 0 ? rawIdentities : identity ? [identity] : [];
    const tokenSource = worker.tokens && typeof worker.tokens === "object" ? worker.tokens : {};
    const tokensKnown = worker.tokensKnown === true || tokenSource.known === true;
    const totalRaw = finiteNonNegative(tokenSource.totalTokens) ? tokenSource.totalTokens : finiteNonNegative(tokenSource.total) ? tokenSource.total : null;
    return {
      id: typeof worker.id === "string" && worker.id.trim() ? worker.id.trim() : null,
      role: typeof worker.role === "string" && worker.role.trim() ? worker.role.trim() : null,
      parentWorkerId: typeof worker.parentWorkerId === "string" && worker.parentWorkerId.trim() ? worker.parentWorkerId.trim() : null,
      provider: provider ?? null,
      model: model ?? null,
      identity: identity,
      identities,
      mixed: identities.length > 1 || worker.mixed === true || worker.mixedModel === true,
      tokens: {
        totalTokens: tokensKnown ? totalRaw : null,
        freshTokens: tokensKnown && finiteNonNegative(tokenSource.freshTokens) ? tokenSource.freshTokens : null,
        cachedTokens: tokensKnown && finiteNonNegative(tokenSource.cachedTokens) ? tokenSource.cachedTokens : null,
        outputTokens: tokensKnown && finiteNonNegative(tokenSource.outputTokens) ? tokenSource.outputTokens : null,
        cacheWriteTokens: tokensKnown && finiteNonNegative(tokenSource.cacheWriteTokens) ? tokenSource.cacheWriteTokens : null,
        cost: tokensKnown && finiteNonNegative(tokenSource.cost) ? tokenSource.cost : null,
        known: tokensKnown,
        observedTotalTokens: finiteNonNegative(tokenSource.observedTotalTokens)
          ? tokenSource.observedTotalTokens
          : totalRaw,
      },
      tokensKnown,
      toolCalls: worker.missingSession ? null : finiteNonNegative(worker.toolCalls) ? worker.toolCalls : null,
      toolCallsByName: worker.missingSession ? null : worker.toolCallsByName && typeof worker.toolCallsByName === "object" ? { ...worker.toolCallsByName } : null,
      errors: worker.missingSession ? null : finiteNonNegative(worker.errors) ? worker.errors : null,
      malformed: worker.malformed === true,
      truncated: worker.truncated === true,
      missingSession: worker.missingSession === true || worker.source === "missing",
      source: worker.source ?? (worker.missingSession ? "missing" : "child-session"),
      modelSource: worker.modelSource ?? null,
      ...(worker.unreadable ? { unreadable: true } : {}),
      ...(worker.tokensFromUsageRecord ? { tokensFromUsageRecord: true } : {}),
    };
  };
  for (const worker of workerInputs) workers.push(normalizeWorker(worker));

  const directCaptured = workers.filter((worker) => !worker.parentWorkerId).length;
  let missingFromSpawns = Math.max(0, expectedFromSummary - directCaptured);
  for (let i = 0; i < missingFromSpawns; i++) {
    workers.push({
      id: null,
      role: null,
      parentWorkerId: null,
      provider: null,
      model: null,
      identity: null,
      identities: [],
      mixed: false,
      tokens: { ...MISSING_WORKER_TOKENS },
      tokensKnown: false,
      toolCalls: null,
      toolCallsByName: null,
      errors: null,
      malformed: false,
      truncated: false,
      missingSession: true,
      source: "missing",
      modelSource: null,
    });
  }
  const workerCountMismatch = directCaptured > expectedFromSummary;

  const parentTokensKnownFinal = parent.tokens.known === true;
  const workersClean = workers.every(
    (worker) => !worker.missingSession && !worker.malformed && !worker.truncated && worker.unreadable !== true,
  );
  const workersTokensKnown =
    workerCaptureComplete &&
    workersClean &&
    workers.every((worker) => worker.tokens.known === true && finiteNonNegative(worker.tokens.totalTokens));
  const parentKnownTotal = parentTokensKnownFinal && finiteNonNegative(parent.tokens.totalTokens) ? parent.tokens.totalTokens : null;
  const totalTokensKnown = parentTokensKnownFinal && parentKnownTotal !== null && workersTokensKnown;
  const workersKnownTotal = workersTokensKnown ? workers.reduce((sum, worker) => sum + (worker.tokens.totalTokens ?? 0), 0) : null;
  const observedWorkerValues = workers
    .map((worker) => worker.tokens.observedTotalTokens)
    .filter((value) => finiteNonNegative(value));
  const observedWorkerTokens =
    workers.length === 0
      ? workerCaptureComplete
        ? 0
        : null
      : observedWorkerValues.length > 0
        ? observedWorkerValues.reduce((sum, value) => sum + value, 0)
        : null;
  const unknownReasons = [];
  if (!parentTokensKnownFinal) unknownReasons.push("parent-usage-unknown");
  if (!workerCaptureComplete) {
    if (captureIssues.length > 0) unknownReasons.push(...captureIssues);
    else unknownReasons.push("worker-capture-incomplete");
  }
  for (const worker of workers) {
    if (worker.tokens.known === true && !worker.missingSession && !worker.malformed && !worker.truncated && worker.unreadable !== true) {
      continue;
    }
    if (worker.missingSession) unknownReasons.push("worker-session-missing");
    else if (worker.malformed || worker.truncated) unknownReasons.push("worker-malformed");
    else if (worker.unreadable) unknownReasons.push("worker-session-unreadable");
    else unknownReasons.push("worker-usage-unknown");
  }
  const uniqueUnknownReasons = [...new Set(unknownReasons)];
  const tokens = {
    parent: parentTokensKnownFinal ? parentKnownTotal : null,
    workers: workersTokensKnown ? workersKnownTotal : null,
    total: totalTokensKnown ? parentKnownTotal + workersKnownTotal : null,
    known: totalTokensKnown,
    parentKnown: parentTokensKnownFinal,
    workersKnown: workersTokensKnown,
    observedParentTokens,
    observedWorkerTokens,
    unknownReasons: uniqueUnknownReasons,
  };

  const workersToolCallsKnown = workers.every((worker) => worker.toolCalls !== null);
  const parentToolCalls = parent.toolCalls;
  const workersToolCalls = workersToolCallsKnown ? workers.reduce((sum, worker) => sum + (worker.toolCalls ?? 0), 0) : null;
  const toolCallsKnown = parentToolCalls !== null && workersToolCallsKnown;
  const toolCalls = {
    parent: parentToolCalls,
    workers: workersToolCalls,
    total: toolCallsKnown ? parentToolCalls + workersToolCalls : null,
    known: toolCallsKnown,
  };

  const workersErrorsKnown = workers.every((worker) => worker.errors !== null);
  const parentErrors = parent.errors;
  const workersErrors = workersErrorsKnown ? workers.reduce((sum, worker) => sum + (worker.errors ?? 0), 0) : null;
  const errorsKnown = parentErrors !== null && workersErrorsKnown;
  const errors = {
    parent: parentErrors,
    workers: workersErrors,
    total: errorsKnown ? parentErrors + workersErrors : null,
    known: errorsKnown,
    subagentSpawnErrors: finiteNonNegative(summary?.orchestration?.subagentErrors) ? summary.orchestration.subagentErrors : null,
    delegationBlocks: finiteNonNegative(summary?.orchestration?.delegationBlocks) ? summary.orchestration.delegationBlocks : null,
  };

  const allWorkersCaptured = workersClean && missingFromSpawns === 0;
  const accountingCaptureComplete =
    Boolean(captureComplete) &&
    !subagentAccounting?.parentSessionMalformed &&
    workerCaptureComplete &&
    allWorkersCaptured;
  const accounting = {
    version: 1,
    protocolModel: typeof protocolModel === "string" ? protocolModel : null,
    captureComplete: accountingCaptureComplete,
    expectedWorkers: expectedFromSummary,
    missingWorkers: missingFromSpawns,
    workerCountMismatch,
    parent,
    workers,
    tokens,
    toolCalls,
    errors,
  };
  accounting.models = evaluateModelVerification(accounting, accounting.protocolModel);
  return accounting;
}

/**
 * Reusable unknown-vs-known total usage signal for budget/reservation accounting.
 * Accepts a cell, accounting block, or metric-like object with `.accounting`.
 * Never treats missing accounting or unknown worker/parent usage as zero.
 */
export function totalUsageSignal(source) {
  const accounting = source?.accounting && typeof source.accounting === "object" ? source.accounting : source;
  const tokens = accounting?.tokens;
  if (!tokens || typeof tokens !== "object") {
    return { known: false, totalTokens: null, unknownReasons: ["missing-accounting"] };
  }
  const reasons = Array.isArray(tokens.unknownReasons) ? tokens.unknownReasons.filter((value) => typeof value === "string") : [];
  if (tokens.known === true && typeof tokens.total === "number" && Number.isFinite(tokens.total) && tokens.total >= 0) {
    return { known: true, totalTokens: tokens.total, unknownReasons: [] };
  }
  return { known: false, totalTokens: null, unknownReasons: reasons.length > 0 ? reasons : ["usage-unknown"] };
}

/**
 * Recursively discover child session JSONLs under `<agentDir>/subagents/<sessionId>/<runId>/session/*.jsonl`
 * starting from `parentSessionId`, deduplicated by canonical path, ignoring `stream.jsonl` and
 * non-existent directories. Sums `usage.totalTokens` and `usage.cost.total` across assistant messages,
 * skipping any record whose `id` was already seen in the parent or an ancestor session (fork-mode copies).
 */
export function aggregateSubagentUsage({ parentSessionId, agentDir, parentEntryIds, parentSessionDir }) {
  const zero = { subagentTokens: 0, subagentCost: 0, subagentSessionCount: 0 };
  if (!parentSessionId || !agentDir) return zero;

  let subagentTokens = 0;
  let subagentCost = 0;
  let subagentSessionCount = 0;

  const queue = [parentSessionId];
  const visitedSessionIds = new Set();
  const seenFiles = new Set();
  const seenRecordIds = new Set();
  if (parentEntryIds) {
    for (const id of parentEntryIds) {
      if (typeof id === "string" && id.trim()) seenRecordIds.add(id.trim());
    }
  }
  if (parentSessionDir) {
    for (const id of extractRecordIdsFromDir(parentSessionDir)) {
      seenRecordIds.add(id);
    }
  }

  while (queue.length > 0) {
    const sessionId = queue.shift();
    if (!sessionId || visitedSessionIds.has(sessionId)) continue;
    visitedSessionIds.add(sessionId);

    const sessionSubagentsDir = path.join(agentDir, "subagents", sessionId);
    if (!fs.existsSync(sessionSubagentsDir)) continue;

    let runEntries;
    try {
      runEntries = fs.readdirSync(sessionSubagentsDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const runEntry of runEntries) {
      if (!runEntry.isDirectory()) continue;
      const runSessionDir = path.join(sessionSubagentsDir, runEntry.name, "session");
      if (!fs.existsSync(runSessionDir)) continue;

      let sessionFiles;
      try {
        sessionFiles = fs.readdirSync(runSessionDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const fileEntry of sessionFiles) {
        if (!fileEntry.isFile() || !fileEntry.name.endsWith(".jsonl") || fileEntry.name === "stream.jsonl") {
          continue;
        }
        const filePath = path.join(runSessionDir, fileEntry.name);
        let canonicalPath;
        try {
          canonicalPath = fs.realpathSync(filePath);
        } catch {
          canonicalPath = path.resolve(filePath);
        }
        if (seenFiles.has(canonicalPath)) continue;
        seenFiles.add(canonicalPath);

        let records;
        try {
          const content = fs.readFileSync(filePath, "utf8");
          records = parseJsonlTolerant(content).records;
        } catch {
          continue;
        }

        subagentSessionCount++;

        const childSessionId = extractSessionIdFromRecords(records, filePath);
        if (childSessionId && !visitedSessionIds.has(childSessionId)) {
          queue.push(childSessionId);
        }

        for (const record of records) {
          if (!record || typeof record !== "object") continue;
          if (record.type !== "message_end" && record.type !== "message") continue;
          const message = record.message;
          if (!message || typeof message !== "object" || message.role !== "assistant") continue;

          const recordId = typeof record.id === "string" && record.id.trim() ? record.id.trim() : null;
          if (recordId) {
            if (seenRecordIds.has(recordId)) continue;
            seenRecordIds.add(recordId);
          }

          const usage = message.usage ?? {};
          const total = Number(usage.totalTokens ?? 0);
          if (Number.isFinite(total)) subagentTokens += total;
          const totalCost = Number(usage.cost?.total ?? 0);
          if (Number.isFinite(totalCost)) subagentCost += totalCost;
        }
      }
    }
  }

  return { subagentTokens, subagentCost, subagentSessionCount };
}

/**
 * Apply aggregated subagent token and cost usage onto a metrics object while
 * preserving the parent/subagent breakdown.
 */
export function applySubagentUsage(metrics, subagentUsage) {
  metrics.parentTokens = metrics.parentTokens ?? metrics.tokens;
  metrics.subagentTokens = subagentUsage.subagentTokens;
  metrics.tokens = metrics.parentTokens + metrics.subagentTokens;
  metrics.parentCost = metrics.parentCost ?? metrics.cost;
  metrics.subagentCost = subagentUsage.subagentCost;
  metrics.cost = metrics.parentCost + metrics.subagentCost;
  metrics.subagentSessionCount = subagentUsage.subagentSessionCount;
  return metrics;
}
