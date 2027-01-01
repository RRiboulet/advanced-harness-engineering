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

// Exact authoritative inheritance-justification refusals emitted by
// `.pi/extensions/subagent/domain/handoff-session.ts` before a worker starts.
// Never substring-match: a near-miss or post-dispatch failure must stay unknown.
// Each mode has its own exact set so a cross-mode message cannot mask a denial.
const AUTHORITATIVE_INHERITANCE_PREDISPATCH_ERRORS = new Map([
  [
    "fork",
    new Set([
      "fork inheritance requires a structured justification recorded by the user through an interactive UI.",
      "fork inheritance requires a structured justification recorded by the user.",
    ]),
  ],
  [
    "lineage",
    new Set([
      "lineage inheritance requires a structured justification recorded by the user through an interactive UI.",
      "lineage inheritance requires a structured justification recorded by the user.",
    ]),
  ],
]);

function hasLaunchedWorkerHandle(details) {
  if (!details || typeof details !== "object" || Array.isArray(details)) return false;
  const nonEmpty = (value) => typeof value === "string" && value.trim().length > 0;
  for (const key of [
    "id",
    "runId",
    "runDir",
    "resultPath",
    "operationId",
    "workerId",
    "taskId",
    "attachCommand",
    "tmuxSession",
    "tmuxTarget",
  ]) {
    if (nonEmpty(details[key])) return true;
  }
  if (details.recovery && typeof details.recovery === "object") return true;
  if (details.workerBrief && typeof details.workerBrief === "object") return true;
  if (Array.isArray(details.runs) || Array.isArray(details.plans)) return true;
  return details.plan !== undefined && details.plan !== null;
}

function directInheritanceMode(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  if (args.handoff !== "fork" && args.handoff !== "lineage") return null;
  if (args.tasks !== undefined) return null;
  return typeof args.task === "string" && args.task.trim().length > 0 ? args.handoff : null;
}

function isAuthoritativeInheritancePredispatchFailure(mode, message) {
  const errors = AUTHORITATIVE_INHERITANCE_PREDISPATCH_ERRORS.get(mode);
  if (!errors) return false;
  return errors.has(textOf(message).trim());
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
  const toolCallIdCounts = new Map();
  const toolResultIdCounts = new Map();
  const assistantSubagentCallsById = new Map();
  const subagentResults = [];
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
          const callId = typeof block.id === "string" && block.id.trim() ? block.id.trim() : null;
          if (callId) toolCallIdCounts.set(callId, (toolCallIdCounts.get(callId) ?? 0) + 1);
          if (block.name === "subagent") {
            subagentSpawns += countSubagentSpawns(block.arguments, subagentSpawnsByRole);
            if (callId) {
              const calls = assistantSubagentCallsById.get(callId) ?? [];
              calls.push(block.arguments);
              assistantSubagentCallsById.set(callId, calls);
            }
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
      const resultCallId = typeof message.toolCallId === "string" && message.toolCallId.trim() ? message.toolCallId.trim() : null;
      if (resultCallId) toolResultIdCounts.set(resultCallId, (toolResultIdCounts.get(resultCallId) ?? 0) + 1);
      toolResults.push({ toolName, durationMs, isError });
      toolDurations[toolName] = (toolDurations[toolName] ?? 0) + durationMs;
      if (toolName === "subagent" && resultCallId) {
        subagentResults.push({
          toolCallId: resultCallId,
          isError,
          details: message.details,
          message,
        });
      }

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

  const preDispatchRejections = [];
  const subagentResultsByCallId = new Map();
  for (const result of subagentResults) {
    const existing = subagentResultsByCallId.get(result.toolCallId) ?? [];
    existing.push(result);
    subagentResultsByCallId.set(result.toolCallId, existing);
  }
  for (const [callId, results] of subagentResultsByCallId) {
    if (results.length !== 1) continue;
    const result = results[0];
    if (!result.isError) continue;
    if (toolCallIdCounts.get(callId) !== 1 || toolResultIdCounts.get(callId) !== 1) continue;
    const calls = assistantSubagentCallsById.get(callId);
    if (!calls || calls.length !== 1) continue;
    const mode = directInheritanceMode(calls[0]);
    if (!mode) continue;
    if (hasLaunchedWorkerHandle(result.details)) continue;
    if (!isAuthoritativeInheritancePredispatchFailure(mode, result.message)) continue;
    const args = calls[0];
    const role = typeof args.role === "string" && args.role.trim() ? args.role.trim() : null;
    const runId =
      result.details && typeof result.details === "object" && typeof result.details.runId === "string" && result.details.runId.trim()
        ? result.details.runId.trim()
        : null;
    preDispatchRejections.push({
      callId,
      role,
      ...(runId ? { runId } : {}),
      evidence: "exact-authoritative-error",
    });
  }

  const toolCallsByName = Object.create(null);
  for (const call of toolCalls) toolCallsByName[call.name] = (toolCallsByName[call.name] ?? 0) + 1;
  const orchestration = {
    subagentSpawns,
    subagentSpawnsByRole,
    subagentErrors,
    delegationBlocks,
  };
  if (preDispatchRejections.length > 0) {
    orchestration.subagentPreDispatchRejections = preDispatchRejections.length;
    orchestration.subagentDispatchedSpawns = Math.max(0, subagentSpawns - preDispatchRejections.length);
  }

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
    orchestration,
    preDispatchRejections,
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

function parseSubagentUsageRecord(record) {
  if (!record || typeof record !== "object") return null;
  if (record.type !== "usage" || record.kind !== "subagent") return null;
  const id = workerIdFromNote(record.note) ?? (nonEmptyString(record.workerId) ? record.workerId.trim() : null);
  const role = roleFromNote(record.note);
  const identity = normalizeModelIdentity(record.provider, record.model) ?? normalizeModelIdentity(record.usage?.provider, record.usage?.model);
  const tokens = readUsageObject(record.usage);
  return { id, role, identity, tokens };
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

// A pre-dispatch rejection creates only the run/session directories; any brief or
// session artifact proves preparation progressed and must stay accounted for.
function isEmptyPredispatchRunLayout(runDir) {
  try {
    const entries = fs.readdirSync(runDir, { withFileTypes: true });
    return entries.length === 1 && entries[0].name === "session" && entries[0].isDirectory();
  } catch {
    return false;
  }
}

const MAX_DURABLE_RUNS_INDEX_BYTES = 4 * 1024 * 1024;
const DURABLE_RUN_STATUSES = new Set(["queued", "running", "completed", "failed", "cancelled", "interrupted"]);
// Mirrors `holdsChild` in `.pi/extensions/subagent/domain/run.ts`, not
// `isTerminal`: `interrupted` is terminal for waits, but its child process may
// still be alive with a partial transcript, so it must fail closed as active.
// Only completed/failed/cancelled release the child and stay terminal.
const ACTIVE_DURABLE_RUN_STATUSES = new Set(["queued", "running", "interrupted"]);

// Bounded read for an agent-writable regular file. Never follows symlinks or
// opens non-regular entries (a FIFO would otherwise block the collector).
function readBoundedRegularTextFile(filePath, maxBytes) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") return { missing: true };
    return { ok: false, reason: "unreadable" };
  }
  if (stat.isSymbolicLink()) return { ok: false, reason: "symlink" };
  if (!stat.isFile()) return { ok: false, reason: "non-regular" };
  if (stat.size > maxBytes) return { ok: false, reason: "oversized" };
  const flags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  let fd = null;
  try {
    fd = fs.openSync(filePath, flags);
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) return { ok: false, reason: "non-regular" };
    if (opened.size > maxBytes) return { ok: false, reason: "oversized" };
    const chunks = [];
    let total = 0;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      total += read;
      if (total > maxBytes) return { ok: false, reason: "oversized" };
      chunks.push(Buffer.from(buffer.subarray(0, read)));
    }
    return { ok: true, text: Buffer.concat(chunks, total).toString("utf8") };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
  }
}

function buildDurableRunGraph(records) {
  const aliasToRecords = new Map();
  const resumeChildren = new Map();
  const add = (map, key, value) => {
    if (!nonEmptyString(key)) return;
    const trimmed = key.trim();
    const list = map.get(trimmed);
    if (list) list.push(value);
    else map.set(trimmed, [value]);
  };
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    add(aliasToRecords, record.id, index);
    add(aliasToRecords, record.runDirBasename, index);
    add(resumeChildren, record.resumeOf, index);
  }
  const graph = { aliasToRecords, resumeChildren };
  const activeAliases = new Set();
  const visitedAliases = new Set();
  const seenRecords = new Set();
  const visitComponent = (seedAliases) => {
    const queue = [];
    const componentAliases = [];
    const enqueue = (value) => {
      if (!nonEmptyString(value)) return;
      const alias = value.trim();
      if (visitedAliases.has(alias)) return;
      visitedAliases.add(alias);
      componentAliases.push(alias);
      queue.push(alias);
    };
    for (const seed of seedAliases) enqueue(seed);
    let active = false;
    let head = 0;
    const visitRecords = (indices) => {
      if (!indices) return;
      for (const index of indices) {
        if (seenRecords.has(index)) continue;
        seenRecords.add(index);
        const record = records[index];
        if (ACTIVE_DURABLE_RUN_STATUSES.has(record.status)) active = true;
        enqueue(record.id);
        enqueue(record.runDirBasename);
        enqueue(record.resumeOf);
      }
    };
    while (head < queue.length) {
      const alias = queue[head++];
      visitRecords(graph.aliasToRecords.get(alias));
      visitRecords(graph.resumeChildren.get(alias));
    }
    if (active) {
      for (const alias of componentAliases) activeAliases.add(alias);
    }
  };
  for (const record of records) {
    for (const alias of [record.id, record.runDirBasename, record.resumeOf]) {
      if (nonEmptyString(alias) && !visitedAliases.has(alias.trim())) visitComponent([alias]);
    }
  }
  return { aliasToRecords, resumeChildren, activeAliases };
}

// Durable run index written by the subagent extension next to the worker run
// directories. An active queued/running/interrupted run (for example a resume
// left behind by an interrupted benchmark) may have a partial transcript, so its
// captured usage is never proven known. completed/failed/cancelled stay terminal.
function readDurableRunsIndex(agentDir, contextId) {
  if (!nonEmptyString(contextId) || !isSafeIdComponent(contextId)) return null;
  const filePath = path.join(agentDir, "subagents", contextId, "runs.json");
  const read = readBoundedRegularTextFile(filePath, MAX_DURABLE_RUNS_INDEX_BYTES);
  if (read.missing) return null;
  const unreadable = { unreadable: true, records: [], graph: null };
  if (!read.ok) return unreadable;
  let parsed;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    return unreadable;
  }
  if (!Array.isArray(parsed)) return unreadable;
  const records = [];
  const seenIds = new Set();
  for (const entry of parsed) {
    if (!isPlainObject(entry) || !nonEmptyString(entry.id)) return unreadable;
    const status = typeof entry.status === "string" ? entry.status.trim().toLowerCase() : null;
    if (!status || !DURABLE_RUN_STATUSES.has(status)) return unreadable;
    if (entry.resumeOf != null && !nonEmptyString(entry.resumeOf)) return unreadable;
    if (entry.runDir != null && !nonEmptyString(entry.runDir)) return unreadable;
    const id = entry.id.trim();
    if (seenIds.has(id)) return unreadable;
    seenIds.add(id);
    records.push({
      id: entry.id.trim(),
      status,
      resumeOf: nonEmptyString(entry.resumeOf) ? entry.resumeOf.trim() : null,
      runDirBasename: nonEmptyString(entry.runDir) ? path.basename(entry.runDir.trim()) : null,
    });
  }
  return { unreadable: false, records, graph: buildDurableRunGraph(records) };
}

function durableRunHasActiveEvidence(worker, durableRuns, extraIds) {
  const { graph } = durableRuns;
  if (!graph) return false;
  for (const value of [worker.id, worker.runDirId, ...extraIds]) {
    if (nonEmptyString(value) && graph.activeAliases.has(value.trim())) return true;
  }
  return false;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isSafeIdComponent(value) {
  return nonEmptyString(value) && value === value.trim() && value !== "." && value !== ".." && !/[\\/\0]/.test(value);
}

function isWithinPath(base, candidate) {
  const relative = path.relative(base, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function usageIsAbsentOrZero(usage) {
  if (!isPlainObject(usage)) return true;
  const values = [usage.totalTokens, usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.cost?.total];
  return values.every((value) => value === undefined || (typeof value === "number" && Number.isFinite(value) && value === 0));
}

function usageTotalsConflict(left, right) {
  if (!isPlainObject(left) || !isPlainObject(right)) return false;
  if (
    finiteNonNegative(left.totalTokens) &&
    finiteNonNegative(right.totalTokens) &&
    left.totalTokens !== right.totalTokens
  ) {
    return true;
  }
  for (const field of ["freshTokens", "cachedTokens", "outputTokens", "cacheWriteTokens"]) {
    if (finiteNonNegative(left[field]) && finiteNonNegative(right[field]) && left[field] !== right[field]) {
      return true;
    }
  }
  if (finiteNonNegative(left.cost) && finiteNonNegative(right.cost)) {
    const tolerance = Math.max(1e-9, Math.abs(right.cost) * 1e-9);
    if (Math.abs(left.cost - right.cost) > tolerance) return true;
  }
  return false;
}

function isIncompleteAbortedAssistant(message) {
  if (!message || typeof message !== "object") return false;
  const abortedOrError =
    message.stopReason === "aborted" ||
    message.stopReason === "error" ||
    (typeof message.errorMessage === "string" && message.errorMessage.trim().length > 0);
  if (!abortedOrError) return false;
  return usageIsAbsentOrZero(message.usage);
}

function recordMessageOf(record) {
  if (!record || typeof record !== "object") return null;
  if (record.type !== "message" && record.type !== "message_end") return null;
  return isPlainObject(record.message) ? record.message : null;
}

function extractSessionHeaderId(records) {
  for (const record of records) {
    if (record && typeof record === "object" && record.type === "session" && nonEmptyString(record.id)) {
      return record.id.trim();
    }
  }
  return null;
}

function readStrictSessionFile(filePath) {
  let content;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  if (!content) return { ok: false, reason: "empty" };
  const lines = content.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0) return { ok: false, reason: "empty" };
  const entries = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line.trim()) continue;
    try {
      entries.push({ index, record: JSON.parse(line) });
    } catch {
      return { ok: false, reason: "malformed" };
    }
  }
  if (entries.length === 0) return { ok: false, reason: "empty" };
  return { ok: true, entries, physicalLineCount: lines.length };
}

function extractBaseRunsFromRecords(records) {
  const byId = new Map();
  const addOne = (value) => {
    if (!isPlainObject(value) || !nonEmptyString(value.id)) return;
    const id = value.id.trim();
    const hasProvider = value.provider !== undefined;
    const hasModel = value.model !== undefined;
    let identity = null;
    let identityInvalid = false;
    if (hasProvider || hasModel) {
      if (nonEmptyString(value.provider) && nonEmptyString(value.model)) {
        identity = normalizeModelIdentity(value.provider, value.model);
        if (!identity) identityInvalid = true;
      } else {
        identityInvalid = true;
      }
    }
    const entry = {
      id,
      attempt: value.attempt,
      mode: typeof value.mode === "string" ? value.mode : null,
      role: nonEmptyString(value.role) ? value.role.trim() : null,
      identity: identity ? identity.identity : null,
      identityInvalid,
      runDir: nonEmptyString(value.runDir) ? value.runDir.trim() : null,
    };
    const list = byId.get(id) ?? [];
    list.push(entry);
    byId.set(id, list);
  };
  for (const record of records) {
    const message = recordMessageOf(record);
    if (!message || message.role !== "toolResult") continue;
    if (message.toolName !== "subagent" || message.isError === true) continue;
    if (!isPlainObject(message.details)) continue;
    addOne(message.details);
    if (Array.isArray(message.details.runs)) {
      for (const run of message.details.runs) addOne(run);
    }
  }
  return byId;
}

function extractUsageByRecords(records) {
  const byId = new Map();
  for (const record of records) {
    const parsed = parseSubagentUsageRecord(record);
    if (!parsed || !parsed.id) continue;
    const list = byId.get(parsed.id) ?? [];
    list.push(parsed);
    byId.set(parsed.id, list);
  }
  return byId;
}

function extractResumeCandidatesFromRecords(records) {
  const callCounts = new Map();
  const callsById = new Map();
  const resultCounts = new Map();
  const resultsById = new Map();
  for (const record of records) {
    const message = recordMessageOf(record);
    if (!message) continue;
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!isPlainObject(block) || block.type !== "toolCall" || !nonEmptyString(block.id)) continue;
        const id = block.id.trim();
        callCounts.set(id, (callCounts.get(id) ?? 0) + 1);
        const list = callsById.get(id) ?? [];
        list.push(block);
        callsById.set(id, list);
      }
    }
    if (message.role === "toolResult" && nonEmptyString(message.toolCallId)) {
      const id = message.toolCallId.trim();
      resultCounts.set(id, (resultCounts.get(id) ?? 0) + 1);
      const list = resultsById.get(id) ?? [];
      list.push(message);
      resultsById.set(id, list);
    }
  }
  const candidates = [];
  let rejectedCandidateCount = 0;
  for (const [toolCallId, blocks] of callsById) {
    if (blocks.length !== 1 || callCounts.get(toolCallId) !== 1) continue;
    const call = blocks[0];
    if (call.name !== "subagent_resume") continue;
    if (resultCounts.get(toolCallId) !== 1) continue;
    const results = resultsById.get(toolCallId) ?? [];
    if (results.length !== 1) continue;
    const result = results[0];
    if (result.toolName !== "subagent_resume" || result.isError === true) continue;
    const args = call.arguments;
    if (!isPlainObject(args)) continue;
    if (args.mode !== undefined) continue;
    if (!nonEmptyString(args.id) || args.id !== args.id.trim()) continue;
    if (typeof args.message !== "string" || !args.message.trim()) continue;
    const details = result.details;
    if (!isPlainObject(details)) continue;
    if (!nonEmptyString(details.id) || details.id !== details.id.trim()) continue;
    if (details.resumeOf !== args.id || details.id === args.id) continue;
    if (details.mode !== "resume") continue;
    if (!Number.isInteger(details.attempt) || details.attempt < 2) continue;
    if (!nonEmptyString(details.sessionFile)) continue;
    if (
      details.usageFromLine !== undefined &&
      (!Number.isInteger(details.usageFromLine) || details.usageFromLine < 1)
    ) {
      rejectedCandidateCount++;
      continue;
    }
    let identity = null;
    if (details.provider !== undefined || details.model !== undefined) {
      if (!nonEmptyString(details.provider) || !nonEmptyString(details.model)) continue;
      identity = normalizeModelIdentity(details.provider, details.model);
      if (!identity) continue;
    }
    if (details.runDir !== undefined && !nonEmptyString(details.runDir)) continue;
    candidates.push({
      toolCallId,
      ancestorId: args.id,
      runId: details.id,
      attempt: details.attempt,
      sessionFile: details.sessionFile.trim(),
      runDir: details.runDir !== undefined ? details.runDir.trim() : null,
      usageFromLine: details.usageFromLine,
      identity: identity ? identity.identity : null,
      role: nonEmptyString(details.role) ? details.role.trim() : null,
    });
  }
  return { candidates, rejectedCandidateCount };
}

function resolveAncestorTranscript({ agentReal, contextId, rootId }) {
  const subagentsRoot = path.join(agentReal, "subagents");
  const contextDir = path.join(subagentsRoot, contextId);
  let contextReal;
  try {
    contextReal = fs.realpathSync(contextDir);
  } catch {
    return null;
  }
  if (contextReal !== contextDir || !fs.statSync(contextReal).isDirectory()) return null;
  const baseRunDir = path.join(contextReal, rootId);
  let baseRunReal;
  try {
    baseRunReal = fs.realpathSync(baseRunDir);
  } catch {
    return null;
  }
  if (baseRunReal !== baseRunDir || !fs.statSync(baseRunReal).isDirectory()) return null;
  const sessionDir = path.join(baseRunReal, "session");
  let sessionReal;
  try {
    sessionReal = fs.realpathSync(sessionDir);
  } catch {
    return null;
  }
  if (sessionReal !== sessionDir || !fs.statSync(sessionReal).isDirectory()) return null;
  let entries;
  try {
    entries = fs.readdirSync(sessionDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const jsonl = entries.filter((entry) => entry.name.endsWith(".jsonl") && entry.name !== "stream.jsonl");
  if (jsonl.length !== 1) return null;
  const rawPath = path.join(sessionDir, jsonl[0].name);
  let canonical;
  try {
    canonical = fs.realpathSync(rawPath);
  } catch {
    return null;
  }
  if (!isWithinPath(baseRunReal, canonical)) return null;
  let stat;
  try {
    stat = fs.statSync(canonical);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  const strict = readStrictSessionFile(canonical);
  if (!strict.ok) return null;
  if (extractSessionHeaderId(strict.entries.map((entry) => entry.record)) !== rootId) return null;
  return { baseRunReal, canonical, rawPath, ...strict };
}

function checkContinuationRunDir({ agentReal, contextId, runId, expectedRunDir }) {
  const subagentsRoot = path.join(agentReal, "subagents");
  const contextDir = path.join(subagentsRoot, contextId);
  let contextReal;
  try {
    contextReal = fs.realpathSync(contextDir);
  } catch {
    return false;
  }
  if (contextReal !== contextDir) return false;
  const runDir = path.join(contextReal, runId);
  let runReal;
  try {
    runReal = fs.realpathSync(runDir);
  } catch {
    return false;
  }
  if (runReal !== runDir || !fs.statSync(runReal).isDirectory()) return false;
  if (expectedRunDir) {
    if (!path.isAbsolute(expectedRunDir) || path.basename(expectedRunDir) !== runId) return false;
    let expectedReal;
    try {
      expectedReal = fs.realpathSync(expectedRunDir);
    } catch {
      return false;
    }
    if (expectedReal !== runReal) return false;
  }
  const sessionPath = path.join(runReal, "session");
  let sessionExists = false;
  try {
    const stat = fs.lstatSync(sessionPath);
    sessionExists = true;
    if (!stat.isDirectory()) return false;
    const sessionReal = fs.realpathSync(sessionPath);
    if (sessionReal !== sessionPath || !fs.statSync(sessionReal).isDirectory()) return false;
  } catch (error) {
    if (!error || error.code !== "ENOENT") return false;
  }
  if (!sessionExists) return true;
  let entries;
  try {
    entries = fs.readdirSync(sessionPath);
  } catch {
    return false;
  }
  return entries.length === 0;
}

function analyzeAssistantUsageSegment(entries, fromLine, toLine) {
  const segment = {
    assistantCount: 0,
    incompleteTurn: false,
    totalKnown: true,
    totalTokens: 0,
    freshKnown: true,
    freshTokens: 0,
    cachedKnown: true,
    cachedTokens: 0,
    outputKnown: true,
    outputTokens: 0,
    cacheWriteKnown: true,
    cacheWriteTokens: 0,
    costKnown: true,
    cost: 0,
  };
  for (const entry of entries) {
    if (entry.index < fromLine || entry.index >= toLine) continue;
    const record = entry.record;
    if (!record || (record.type !== "message" && record.type !== "message_end")) continue;
    const message = record.message;
    if (!isPlainObject(message) || message.role !== "assistant") continue;
    segment.assistantCount++;
    if (isIncompleteAbortedAssistant(message)) {
      segment.incompleteTurn = true;
      segment.totalKnown = false;
      segment.freshKnown = false;
      segment.cachedKnown = false;
      segment.outputKnown = false;
      segment.cacheWriteKnown = false;
      segment.costKnown = false;
      continue;
    }
    const usage = isPlainObject(message.usage) ? message.usage : {};
    if (!finiteNonNegative(usage.totalTokens)) segment.totalKnown = false;
    else segment.totalTokens += usage.totalTokens;
    if (!finiteNonNegative(usage.input)) segment.freshKnown = false;
    else segment.freshTokens += usage.input;
    if (!finiteNonNegative(usage.cacheRead)) segment.cachedKnown = false;
    else segment.cachedTokens += usage.cacheRead;
    if (!finiteNonNegative(usage.output)) segment.outputKnown = false;
    else segment.outputTokens += usage.output;
    if (!finiteNonNegative(usage.cacheWrite)) segment.cacheWriteKnown = false;
    else segment.cacheWriteTokens += usage.cacheWrite;
    if (!finiteNonNegative(usage.cost?.total)) segment.costKnown = false;
    else segment.cost += usage.cost.total;
  }
  return segment;
}

function usageCostMatches(left, right) {
  return Math.abs(left - right) <= Math.max(1e-9, Math.abs(right) * 1e-9);
}

function validateResumeLineage({ agentReal, contextId, rootId, nodes, baseEntry, usageById, workers }) {
  if (baseEntry.identityInvalid) return null;
  if (!Number.isInteger(baseEntry.attempt) || baseEntry.attempt < 1) return null;
  const ancestor = resolveAncestorTranscript({ agentReal, contextId, rootId });
  if (!ancestor) return null;
  if (baseEntry.runDir) {
    if (!path.isAbsolute(baseEntry.runDir)) return null;
    let baseRunDirReal;
    try {
      baseRunDirReal = fs.realpathSync(baseEntry.runDir);
    } catch {
      return null;
    }
    if (baseRunDirReal !== ancestor.baseRunReal || path.basename(baseEntry.runDir) !== rootId) return null;
  }
  const rootWorkers = workers.filter(
    (worker) =>
      worker &&
      worker.id === rootId &&
      worker.source === "child-session" &&
      worker.missingSession !== true &&
      worker.transcriptCanonicalPath === ancestor.canonical,
  );
  if (rootWorkers.length !== 1) return null;
  const rootWorker = rootWorkers[0];
  if (rootWorker.malformed || rootWorker.truncated || rootWorker.unreadable) return null;
  const rootIdentities = Array.isArray(rootWorker.identities)
    ? rootWorker.identities.filter((value) => typeof value === "string" && value.trim())
    : [];
  if (rootIdentities.length > 1) return null;

  const identities = new Set();
  const addIdentity = (value) => {
    if (typeof value === "string" && value.trim()) identities.add(value.trim());
  };
  if (baseEntry.identity) addIdentity(baseEntry.identity);
  for (const identity of rootIdentities) addIdentity(identity);

  const roles = new Set();
  const addRole = (value) => {
    if (typeof value === "string" && value.trim()) roles.add(value.trim());
  };
  addRole(baseEntry.role);

  const lineageIds = [rootId];
  let previousId = rootId;
  let previousAttempt = baseEntry.attempt;
  let lastUsageFromLine = null;
  for (const node of nodes) {
    if (node.ancestorId !== previousId) return null;
    if (!Number.isInteger(node.attempt) || node.attempt !== previousAttempt + 1) return null;
    if (!path.isAbsolute(node.sessionFile)) return null;
    let canonicalSession;
    try {
      canonicalSession = fs.realpathSync(path.resolve(node.sessionFile));
    } catch {
      return null;
    }
    if (canonicalSession !== ancestor.canonical || !isWithinPath(ancestor.baseRunReal, canonicalSession)) return null;
    if (
      !checkContinuationRunDir({
        agentReal,
        contextId,
        runId: node.runId,
        expectedRunDir: node.runDir,
      })
    ) {
      return null;
    }
    if (
      !Number.isInteger(node.usageFromLine) ||
      node.usageFromLine < 1 ||
      node.usageFromLine > ancestor.physicalLineCount
    ) {
      return null;
    }
    if (lastUsageFromLine !== null && node.usageFromLine < lastUsageFromLine) return null;
    lastUsageFromLine = node.usageFromLine;
    addIdentity(node.identity);
    addRole(node.role);
    lineageIds.push(node.runId);
    previousId = node.runId;
    previousAttempt = node.attempt;
  }
  if (roles.size > 1) return null;

  const usageEntriesByRunId = new Map();
  for (const id of lineageIds) {
    const entries = usageById.get(id) ?? [];
    if (entries.length > 1) return null;
    const entry = entries[0] ?? null;
    if (entry && entry.tokens.known !== true) return null;
    usageEntriesByRunId.set(id, entry);
    if (entry?.identity) addIdentity(entry.identity.identity);
  }
  if (identities.size > 1) return null;

  let incomplete = false;
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index];
    let endLine;
    if (index + 1 < nodes.length) {
      endLine = nodes[index + 1].usageFromLine;
    } else {
      endLine = ancestor.physicalLineCount;
    }
    if (endLine < node.usageFromLine) return null;
    const segment = analyzeAssistantUsageSegment(ancestor.entries, node.usageFromLine, endLine);
    if (segment.assistantCount === 0 || segment.incompleteTurn || !segment.totalKnown) incomplete = true;
    const usageEntry = usageEntriesByRunId.get(node.runId);
    if (!usageEntry) continue;
    const tokens = usageEntry.tokens;
    if (segment.assistantCount === 0) {
      if (finiteNonNegative(tokens.totalTokens) && tokens.totalTokens > 0) return null;
      continue;
    }
    if (!segment.totalKnown) {
      if (finiteNonNegative(tokens.totalTokens) && tokens.totalTokens > 0) return null;
      continue;
    }
    if (!finiteNonNegative(tokens.totalTokens) || tokens.totalTokens !== segment.totalTokens) return null;
    if (tokens.freshTokens !== null && (!segment.freshKnown || tokens.freshTokens !== segment.freshTokens)) return null;
    if (tokens.cachedTokens !== null && (!segment.cachedKnown || tokens.cachedTokens !== segment.cachedTokens)) return null;
    if (tokens.outputTokens !== null && (!segment.outputKnown || tokens.outputTokens !== segment.outputTokens)) return null;
    if (tokens.cacheWriteTokens !== null && (!segment.cacheWriteKnown || tokens.cacheWriteTokens !== segment.cacheWriteTokens)) {
      return null;
    }
    if (tokens.cost !== null && (!segment.costKnown || !usageCostMatches(tokens.cost, segment.cost))) return null;
  }

  return {
    rootId,
    contextId,
    continuationIds: nodes.map((node) => node.runId),
    incomplete,
    attempts: [
      { id: rootId, attempt: baseEntry.attempt },
      ...nodes.map((node) => ({
        id: node.runId,
        attempt: node.attempt,
        ...(node.usageFromLine !== undefined ? { usageFromLine: node.usageFromLine } : {}),
      })),
    ],
  };
}

function resolveResumeLineages({ agentDir, proofSources, workers }) {
  const lineages = [];
  let rejectedCandidateCount = 0;
  let agentReal;
  try {
    agentReal = fs.realpathSync(agentDir);
    if (!fs.statSync(agentReal).isDirectory()) return { lineages, rejectedCandidateCount };
  } catch {
    return { lineages, rejectedCandidateCount };
  }
  const contexts = new Map();
  const mergeMap = (target, source) => {
    for (const [key, list] of source) {
      const existing = target.get(key) ?? [];
      existing.push(...list);
      target.set(key, existing);
    }
  };
  for (const source of proofSources) {
    if (!source || !nonEmptyString(source.contextId) || source.headerId !== source.contextId) continue;
    const contextId = source.contextId;
    let context = contexts.get(contextId);
    if (!context) {
      context = { contextId, candidates: [], baseById: new Map(), usageById: new Map() };
      contexts.set(contextId, context);
    }
    const extracted = extractResumeCandidatesFromRecords(source.records);
    rejectedCandidateCount += extracted.rejectedCandidateCount;
    for (const candidate of extracted.candidates) {
      context.candidates.push({ ...candidate, contextId });
    }
    mergeMap(context.baseById, extractBaseRunsFromRecords(source.records));
    mergeMap(context.usageById, extractUsageByRecords(source.records));
  }

  const approved = [];
  for (const context of contexts.values()) {
    if (context.candidates.length === 0) continue;
    const structurallyValid = [];
    for (const candidate of context.candidates) {
      if (
        !isSafeIdComponent(context.contextId) ||
        !isSafeIdComponent(candidate.ancestorId) ||
        !isSafeIdComponent(candidate.runId) ||
        !path.isAbsolute(candidate.sessionFile)
      ) {
        rejectedCandidateCount++;
        continue;
      }
      structurallyValid.push(candidate);
    }
    const byRunId = new Map();
    for (const candidate of structurallyValid) {
      const list = byRunId.get(candidate.runId) ?? [];
      list.push(candidate);
      byRunId.set(candidate.runId, list);
    }
    const duplicateRunIds = new Set();
    for (const [runId, list] of byRunId) {
      if (list.length > 1) duplicateRunIds.add(runId);
    }
    const groups = new Map();
    for (const candidate of structurallyValid) {
      let current = candidate;
      const visited = new Set();
      let rootId = null;
      let failed = false;
      while (true) {
        if (visited.has(current.runId)) {
          failed = true;
          break;
        }
        visited.add(current.runId);
        const parents = byRunId.get(current.ancestorId);
        if (!parents || parents.length === 0) {
          rootId = current.ancestorId;
          break;
        }
        if (parents.length > 1) {
          failed = true;
          break;
        }
        current = parents[0];
      }
      if (failed) {
        rejectedCandidateCount++;
        continue;
      }
      let group = groups.get(rootId);
      if (!group) {
        group = { rootId, candidates: [] };
        groups.set(rootId, group);
      }
      group.candidates.push(candidate);
    }

    for (const group of groups.values()) {
      let invalid = duplicateRunIds.has(group.rootId);
      const seenRunIds = new Set();
      const childByParent = new Map();
      for (const candidate of group.candidates) {
        if (seenRunIds.has(candidate.runId) || duplicateRunIds.has(candidate.runId)) invalid = true;
        seenRunIds.add(candidate.runId);
        if (childByParent.has(candidate.ancestorId)) invalid = true;
        childByParent.set(candidate.ancestorId, candidate);
      }
      if (invalid) {
        rejectedCandidateCount += group.candidates.length;
        continue;
      }
      const nodes = [];
      const used = new Set();
      let parentId = group.rootId;
      while (true) {
        const next = childByParent.get(parentId);
        if (!next) break;
        if (used.has(next.runId)) {
          invalid = true;
          break;
        }
        used.add(next.runId);
        nodes.push(next);
        parentId = next.runId;
      }
      if (invalid || nodes.length !== group.candidates.length) {
        rejectedCandidateCount += group.candidates.length;
        continue;
      }
      const baseEntries = context.baseById.get(group.rootId) ?? [];
      if (baseEntries.length !== 1) {
        rejectedCandidateCount += nodes.length;
        continue;
      }
      const lineage = validateResumeLineage({
        agentReal,
        contextId: context.contextId,
        rootId: group.rootId,
        nodes,
        baseEntry: baseEntries[0],
        usageById: context.usageById,
        workers,
      });
      if (!lineage) {
        rejectedCandidateCount += nodes.length;
        continue;
      }
      approved.push(lineage);
    }
  }

  const idCounts = new Map();
  for (const lineage of approved) {
    for (const id of [lineage.rootId, ...lineage.continuationIds]) {
      idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
    }
  }
  const collidedIds = new Set([...idCounts].filter(([, count]) => count > 1).map(([id]) => id));
  for (const lineage of approved) {
    if (collidedIds.has(lineage.rootId) || lineage.continuationIds.some((id) => collidedIds.has(id))) {
      rejectedCandidateCount += lineage.continuationIds.length;
      continue;
    }
    lineages.push(lineage);
  }
  return { lineages, rejectedCandidateCount };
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
  const captureIssuesIgnoringPredispatchEmpty = [];
  const issueOrigins = new Map();
  const addCaptureIssue = (issue, { predispatchCandidate = false, runDirId = null } = {}) => {
    if (typeof issue !== "string" || !issue) return;
    if (!captureIssues.includes(issue)) captureIssues.push(issue);
    if (!predispatchCandidate && !captureIssuesIgnoringPredispatchEmpty.includes(issue)) {
      captureIssuesIgnoringPredispatchEmpty.push(issue);
    }
    let origins = issueOrigins.get(issue);
    if (!origins) {
      origins = new Set();
      issueOrigins.set(issue, origins);
    }
    origins.add(runDirId ?? null);
  };
  const markWorkerIncomplete = (
    worker,
    runDirId = worker.runDirId ?? null,
    issue = "worker-session-incomplete",
  ) => {
    const observed = finiteNonNegative(worker.tokens?.observedTotalTokens)
      ? worker.tokens.observedTotalTokens
      : finiteNonNegative(worker.tokens?.totalTokens)
        ? worker.tokens.totalTokens
        : null;
    worker.incomplete = true;
    worker.tokensKnown = false;
    worker.tokens = {
      ...(worker.tokens && typeof worker.tokens === "object" ? worker.tokens : {}),
      totalTokens: null,
      freshTokens: null,
      cachedTokens: null,
      outputTokens: null,
      cacheWriteTokens: null,
      cost: null,
      known: false,
      observedTotalTokens: observed,
    };
    worker.toolCalls = null;
    worker.toolCallsByName = null;
    worker.errors = null;
    addCaptureIssue(issue, { runDirId });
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
  const parentUsageDuplicates = new Set();
  let usageIndex = 0;
  for (const record of parentData.records) {
    const parsed = parseSubagentUsageRecord(record);
    if (!parsed) continue;
    const key = parsed.id ?? `usage-record-${usageIndex + 1}`;
    usageIndex++;
    if (parentUsageById.has(key)) {
      parentUsageDuplicates.add(key);
      continue;
    }
    parentUsageById.set(key, parsed);
  }
  const proofSources = [];
  if (parentData.records.length > 0 && nonEmptyString(parentSessionId)) {
    proofSources.push({
      contextId: parentSessionId,
      headerId: extractSessionHeaderId(parentData.records),
      records: parentData.records,
    });
  }

  const makeMissingWorker = ({ id = null, role = null, parentWorkerId = null, runDirId = null, malformed = false, truncated = false, unreadable = false } = {}) => ({
    id,
    role,
    parentWorkerId,
    ...(runDirId ? { runDirId } : {}),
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
    resumeContinuations: [],
    parentSessionModels,
    parentSessionMalformed,
    parentTraceAvailable,
    captureComplete: false,
    captureCompleteIgnoringPredispatchEmpty: false,
    captureIssues: [...captureIssues],
    captureIssuesIgnoringPredispatchEmpty: [...captureIssuesIgnoringPredispatchEmpty],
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
  let workers = [];
  const durableRunsByContext = new Map();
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

    const durableRuns = readDurableRunsIndex(agentDir, sessionId);
    if (durableRuns) {
      durableRunsByContext.set(sessionId, durableRuns);
      if (durableRuns.unreadable) addCaptureIssue("worker-runs-index-unreadable");
    }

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
        addCaptureIssue("worker-session-unavailable", { runDirId: runEntry.name });
        workers.push(makeMissingWorker({ role: briefRole, runDirId: runEntry.name }));
        continue;
      }

      let sessionFiles;
      try {
        sessionFiles = fs.readdirSync(runSessionDir, { withFileTypes: true });
      } catch {
        addCaptureIssue("worker-session-unreadable", { runDirId: runEntry.name });
        workers.push(makeMissingWorker({ role: briefRole, runDirId: runEntry.name, unreadable: true }));
        continue;
      }
      if (sessionFiles.length === 0 && isEmptyPredispatchRunLayout(runDir)) {
        addCaptureIssue("worker-session-empty", { predispatchCandidate: true, runDirId: runEntry.name });
        workers.push({
          ...makeMissingWorker({ role: briefRole, runDirId: runEntry.name }),
          emptyPredispatchRunDir: true,
        });
        continue;
      }
      let runHadSessionFile = false;
      const durableSessionFiles = sessionFiles.filter(
        (entry) => entry.isFile() && entry.name.endsWith(".jsonl") && entry.name !== "stream.jsonl",
      );
      const duplicateSessionEvidence = durableSessionFiles.length > 1;
      if (duplicateSessionEvidence) {
        addCaptureIssue("worker-session-duplicate", { runDirId: runEntry.name });
      }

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
          addCaptureIssue("worker-session-unreadable", { runDirId: runEntry.name });
          workers.push(makeMissingWorker({ id: sessionIdFromFilename(filePath), role: briefRole, runDirId: runEntry.name, unreadable: true }));
          continue;
        }
        const records = parsed.records;
        subagentSessionCount++;

        const childSessionId = extractSessionIdFromRecords(records, filePath);
        if (childSessionId && !visitedSessionIds.has(childSessionId)) {
          queue.push(childSessionId);
        }

        const headerIdForSource = extractSessionHeaderId(records);
        const ownRecords = [];
        const modelDetails = [];
        let sawAssistant = false;
        let sawTokenObservation = false;
        let incomplete = false;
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
          ownRecords.push(record);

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
            const abortedWithoutUsage = isIncompleteAbortedAssistant(message);
            const usageAbsent = !isPlainObject(message.usage);
            if (abortedWithoutUsage || usageAbsent || !finiteNonNegative(usage.totalTokens)) {
              allTotalKnown = false;
              if (abortedWithoutUsage || usageAbsent) incomplete = true;
            } else {
              sawTokenObservation = true;
            }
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
        if (malformed) addCaptureIssue("worker-session-malformed", { runDirId: runEntry.name });
        if (truncated) addCaptureIssue("worker-session-truncated", { runDirId: runEntry.name });
        if (incomplete) addCaptureIssue("worker-session-incomplete", { runDirId: runEntry.name });
        if (!sawAssistant) addCaptureIssue("worker-session-empty", { runDirId: runEntry.name });
        const complete = !malformed && !truncated && !incomplete;
        const models = buildModelObservations(modelDetails);
        const tokensKnown = sawAssistant && allTotalKnown && complete;
        const worker = {
          id: childSessionId,
          role: briefRole,
          parentWorkerId: sessionId === parentSessionId ? null : sessionId,
          runDirId: runEntry.name,
          transcriptCanonicalPath: canonicalPath,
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
          incomplete,
          missingSession: false,
          source: "child-session",
        };
        if (headerIdForSource && headerIdForSource === childSessionId) {
          proofSources.push({ contextId: childSessionId, headerId: headerIdForSource, records: ownRecords });
        }
        if (duplicateSessionEvidence) {
          markWorkerIncomplete(worker, runEntry.name, "worker-session-duplicate");
        }
        workers.push(worker);
      }
      if (!runHadSessionFile) {
        addCaptureIssue("worker-session-empty", { runDirId: runEntry.name });
        workers.push(makeMissingWorker({ role: briefRole, runDirId: runEntry.name }));
      }
    }
  }

  const { lineages: resumeContinuations, rejectedCandidateCount } = resolveResumeLineages({
    agentDir,
    proofSources,
    workers,
  });
  if (rejectedCandidateCount > 0) addCaptureIssue("worker-resume-unproven");
  const aliasRootByRunId = new Map();
  for (const lineage of resumeContinuations) {
    for (const runId of lineage.continuationIds) aliasRootByRunId.set(runId, lineage.rootId);
  }
  if (aliasRootByRunId.size > 0) {
    workers = workers.filter(
      (worker) =>
        !worker ||
        (!aliasRootByRunId.has(worker.runDirId) && !aliasRootByRunId.has(worker.id)),
    );
    for (const [issue, origins] of issueOrigins) {
      if (origins.has(null)) continue;
      if ([...origins].every((runDirId) => aliasRootByRunId.has(runDirId))) {
        const remove = (list) => {
          const index = list.indexOf(issue);
          if (index !== -1) list.splice(index, 1);
        };
        remove(captureIssues);
        remove(captureIssuesIgnoringPredispatchEmpty);
      }
    }
  }
  for (const lineage of resumeContinuations) {
    if (!lineage.incomplete) continue;
    const rootWorker = workers.find(
      (worker) => worker && worker.id === lineage.rootId && worker.source === "child-session" && worker.missingSession !== true,
    );
    if (!rootWorker) continue;
    markWorkerIncomplete(rootWorker, rootWorker.runDirId);
  }

  const childWorkersById = new Map();
  for (const worker of workers) {
    if (!worker || worker.source === "parent-usage" || !worker.id) continue;
    const list = childWorkersById.get(worker.id) ?? [];
    list.push(worker);
    childWorkersById.set(worker.id, list);
  }
  for (const list of childWorkersById.values()) {
    if (list.length < 2) continue;
    for (const worker of list) {
      markWorkerIncomplete(worker, worker.runDirId ?? null, "worker-session-duplicate");
    }
  }

  // Supplement workers with parent-session usage records when child traces are absent.
  // Present child traces always win for tokens/tools/errors, even when their own
  // usage is unknown: a complete parent usage record must never mask an incomplete
  // child transcript. Usage records still fill missing models/roles and create an
  // explicit missing placeholder when no child trace exists at all.
  const workersById = new Map();
  for (const worker of workers) {
    if (worker.id && !workersById.has(worker.id)) workersById.set(worker.id, worker);
  }
  const lineageRootIds = new Set(resumeContinuations.map((lineage) => lineage.rootId));
  const resumeInvolvedIds = new Set();
  const resumeInvolvedSessionFiles = new Set();
  for (const record of parentData.records) {
    const message = recordMessageOf(record);
    if (!message) continue;
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!isPlainObject(block) || block.type !== "toolCall" || block.name !== "subagent_resume") continue;
        if (isPlainObject(block.arguments) && nonEmptyString(block.arguments.id)) {
          resumeInvolvedIds.add(block.arguments.id.trim());
        }
      }
    }
    if (message.role === "toolResult" && message.toolName === "subagent_resume" && isPlainObject(message.details)) {
      for (const value of [message.details.id, message.details.resumeOf]) {
        if (nonEmptyString(value)) resumeInvolvedIds.add(value.trim());
      }
      if (nonEmptyString(message.details.sessionFile)) {
        resumeInvolvedSessionFiles.add(path.resolve(message.details.sessionFile.trim()));
      }
    }
  }
  for (const [key, usage] of parentUsageById) {
    const duplicateUsage = parentUsageDuplicates.has(key);
    let matched = usage.id ? workersById.get(usage.id) : null;
    if (!matched && usage.id && aliasRootByRunId.has(usage.id)) {
      matched = workersById.get(aliasRootByRunId.get(usage.id)) ?? null;
    }
    if (matched) {
      if (!matched.role && usage.role) matched.role = usage.role;
      let identityConflict = false;
      if (!matched.identity && usage.identity) {
        matched.provider = usage.identity.provider;
        matched.model = usage.identity.model;
        matched.identity = usage.identity.identity;
        matched.identities = [usage.identity.identity];
        matched.modelSource = "parent-usage";
      } else if (matched.identity && usage.identity && matched.identity !== usage.identity.identity) {
        identityConflict = true;
      }
      if (matched.missingSession === true && !matched.tokensKnown && usage.tokens.known) {
        matched.tokens = { ...usage.tokens, observedTotalTokens: usage.tokens.totalTokens };
        matched.tokensKnown = true;
        matched.tokensFromUsageRecord = true;
      }
      const isResumeAlias = Boolean(usage.id && aliasRootByRunId.has(usage.id));
      const isLineageRoot = Boolean(matched.id && lineageRootIds.has(matched.id));
      const isResumeInvolved =
        Boolean(usage.id && resumeInvolvedIds.has(usage.id)) ||
        Boolean(matched.id && resumeInvolvedIds.has(matched.id)) ||
        Boolean(matched.transcriptCanonicalPath && resumeInvolvedSessionFiles.has(path.resolve(matched.transcriptCanonicalPath)));
      const usageConflict =
        !isResumeAlias &&
        !isLineageRoot &&
        !isResumeInvolved &&
        matched.tokensKnown === true &&
        matched.tokens?.known === true &&
        usage.tokens.known === true &&
        usageTotalsConflict(matched.tokens, usage.tokens);
      const issues = [];
      if (duplicateUsage) issues.push("worker-usage-duplicate");
      if (identityConflict) issues.push("worker-model-conflict");
      if (usageConflict) issues.push("worker-usage-conflict");
      if (issues.length > 0) {
        markWorkerIncomplete(matched, matched.runDirId ?? null, issues[0]);
        for (const issue of issues.slice(1)) addCaptureIssue(issue, { runDirId: matched.runDirId ?? null });
      }
      continue;
    }
    const identity = usage.identity;
    const placeholder = {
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
      incomplete: false,
      missingSession: true,
      source: "parent-usage",
      modelSource: identity ? "parent-usage" : null,
    };
    if (duplicateUsage) {
      markWorkerIncomplete(placeholder, null, "worker-usage-duplicate");
    }
    workers.push(placeholder);
  }

  for (const worker of workers) {
    const contextId = worker.parentWorkerId ?? parentSessionId;
    const durableRuns = durableRunsByContext.get(contextId);
    if (!durableRuns) continue;
    if (durableRuns.unreadable) {
      markWorkerIncomplete(worker, worker.runDirId ?? null);
      continue;
    }
    const extraIds = [];
    for (const lineage of resumeContinuations) {
      if (lineage.rootId === worker.id || lineage.rootId === worker.runDirId) {
        extraIds.push(...lineage.continuationIds);
      }
    }
    if (!durableRunHasActiveEvidence(worker, durableRuns, extraIds)) continue;
    markWorkerIncomplete(worker, worker.runDirId ?? null);
  }

  const isMissingWorker = (worker) => worker.missingSession || worker.source === "missing";
  if (workers.some(isMissingWorker)) {
    if (!captureIssues.includes("worker-session-missing")) captureIssues.push("worker-session-missing");
    if (
      workers.some((worker) => worker.emptyPredispatchRunDir !== true && isMissingWorker(worker)) &&
      !captureIssuesIgnoringPredispatchEmpty.includes("worker-session-missing")
    ) {
      captureIssuesIgnoringPredispatchEmpty.push("worker-session-missing");
    }
  }
  const isCompleteWorker = (worker) =>
    !worker.missingSession &&
    worker.source !== "missing" &&
    !worker.malformed &&
    !worker.truncated &&
    worker.incomplete !== true &&
    worker.unreadable !== true;
  const workersComplete = workers.every(isCompleteWorker);
  const workersCompleteIgnoringPredispatchEmpty = workers.every(
    (worker) => worker.emptyPredispatchRunDir === true || isCompleteWorker(worker),
  );
  return {
    subagentTokens,
    subagentCost,
    subagentSessionCount,
    workers,
    resumeContinuations,
    parentSessionModels,
    parentSessionMalformed,
    parentTraceAvailable,
    captureComplete: captureIssues.length === 0 && workersComplete && agentDirAvailable,
    captureCompleteIgnoringPredispatchEmpty:
      captureIssuesIgnoringPredispatchEmpty.length === 0 && workersCompleteIgnoringPredispatchEmpty && agentDirAvailable,
    captureIssues: [...captureIssues],
    captureIssuesIgnoringPredispatchEmpty: [...captureIssuesIgnoringPredispatchEmpty],
  };
}

export function mergeSubagentAccounting(parts) {
  const merged = {
    subagentTokens: 0,
    subagentCost: 0,
    subagentSessionCount: 0,
    workers: [],
    resumeContinuations: [],
    parentSessionModels: emptyParentModels(),
    parentSessionMalformed: false,
    parentTraceAvailable: null,
    captureIssues: [],
    captureIssuesIgnoringPredispatchEmpty: [],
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
    if (Array.isArray(part.resumeContinuations)) {
      for (const lineage of part.resumeContinuations) {
        if (lineage && typeof lineage === "object") merged.resumeContinuations.push(lineage);
      }
    }
    if (typeof part.captureComplete === "boolean") anyExplicitCapture = true;
    if (part.parentTraceAvailable === true && merged.parentTraceAvailable !== false) merged.parentTraceAvailable = true;
    if (part.parentTraceAvailable === false) merged.parentTraceAvailable = false;
    for (const issue of Array.isArray(part.captureIssues) ? part.captureIssues : []) {
      if (typeof issue === "string" && issue && !merged.captureIssues.includes(issue)) merged.captureIssues.push(issue);
    }
    const partIgnoringIssues = Array.isArray(part.captureIssuesIgnoringPredispatchEmpty)
      ? part.captureIssuesIgnoringPredispatchEmpty
      : Array.isArray(part.captureIssues)
        ? part.captureIssues
        : [];
    for (const issue of partIgnoringIssues) {
      if (typeof issue === "string" && issue && !merged.captureIssuesIgnoringPredispatchEmpty.includes(issue)) {
        merged.captureIssuesIgnoringPredispatchEmpty.push(issue);
      }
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
        replacement.incomplete = replacement.incomplete === true || existing.incomplete === true;
        if (replacement.missingSession === true && !replacement.tokensKnown && existing.tokensKnown) {
          replacement.tokens = { ...existing.tokens };
          replacement.tokensKnown = true;
          replacement.tokensFromUsageRecord = true;
        }
        workerMap.set(key, replacement);
      } else if (!existing.identity && worker.identity) {
        const combined = {
          ...existing,
          ...worker,
          source: existing.source,
          tokens: existing.tokens,
          incomplete: existing.incomplete === true || worker.incomplete === true,
        };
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
      (worker) =>
        !worker.missingSession &&
        worker.source !== "missing" &&
        !worker.malformed &&
        !worker.truncated &&
        worker.incomplete !== true &&
        worker.unreadable !== true,
    );
    merged.captureComplete =
      allPartsComplete &&
      merged.parentTraceAvailable !== false &&
      !merged.parentSessionMalformed &&
      workersComplete &&
      merged.captureIssues.length === 0;
    const allPartsBaseComplete = parts.every((part) => {
      if (!part || typeof part !== "object") return true;
      const hasBase = typeof part.captureCompleteIgnoringPredispatchEmpty === "boolean";
      if (hasBase) return part.captureCompleteIgnoringPredispatchEmpty === true;
      if (typeof part.captureComplete === "boolean") return part.captureComplete === true;
      return true;
    });
    const workersCompleteIgnoring = merged.workers.every(
      (worker) =>
        worker.emptyPredispatchRunDir === true ||
        (!worker.missingSession &&
          worker.source !== "missing" &&
          !worker.malformed &&
          !worker.truncated &&
          worker.incomplete !== true &&
          worker.unreadable !== true),
    );
    merged.captureCompleteIgnoringPredispatchEmpty =
      allPartsBaseComplete &&
      merged.parentTraceAvailable !== false &&
      !merged.parentSessionMalformed &&
      workersCompleteIgnoring &&
      merged.captureIssuesIgnoringPredispatchEmpty.length === 0;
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
  const rawWorkerInputs = Array.isArray(subagentAccounting?.workers) ? subagentAccounting.workers : [];
  const preDispatchRejections = Array.isArray(summary?.preDispatchRejections)
    ? summary.preDispatchRejections.filter((entry) => entry && typeof entry === "object")
    : [];
  const rejectionsFromOrchestration = finiteNonNegative(summary?.orchestration?.subagentPreDispatchRejections)
    ? Math.trunc(summary.orchestration.subagentPreDispatchRejections)
    : preDispatchRejections.length;
  const rawSpawnCount = finiteNonNegative(summary?.orchestration?.subagentSpawns)
    ? Math.trunc(summary.orchestration.subagentSpawns)
    : 0;
  const expectedFromSummary = finiteNonNegative(summary?.orchestration?.subagentDispatchedSpawns)
    ? Math.trunc(summary.orchestration.subagentDispatchedSpawns)
    : Math.max(0, rawSpawnCount - rejectionsFromOrchestration);
  const hasCaptureMetadata = typeof subagentAccounting?.captureComplete === "boolean";

  const candidateIndices = [];
  for (let i = 0; i < rawWorkerInputs.length; i++) {
    const worker = rawWorkerInputs[i];
    if (
      worker &&
      typeof worker === "object" &&
      worker.emptyPredispatchRunDir === true &&
      typeof worker.runDirId === "string" &&
      worker.runDirId.trim()
    ) {
      candidateIndices.push(i);
    }
  }
  const excludedIndices = new Set();
  if (candidateIndices.length > 0) {
    const candidatesByRunDirId = new Map();
    for (const idx of candidateIndices) {
      const runDirId = rawWorkerInputs[idx].runDirId.trim();
      const list = candidatesByRunDirId.get(runDirId) ?? [];
      list.push(idx);
      candidatesByRunDirId.set(runDirId, list);
    }
    const structuredProofCounts = new Map();
    let structuredCount = 0;
    for (const proof of preDispatchRejections) {
      if (typeof proof?.runId === "string" && proof.runId.trim()) {
        const runId = proof.runId.trim();
        structuredProofCounts.set(runId, (structuredProofCounts.get(runId) ?? 0) + 1);
        structuredCount++;
      }
    }
    let structuredAllMatched = true;
    for (const [runId, count] of structuredProofCounts) {
      const matches = candidatesByRunDirId.get(runId) ?? [];
      if (count === 1 && matches.length === 1 && !excludedIndices.has(matches[0])) {
        excludedIndices.add(matches[0]);
      } else {
        structuredAllMatched = false;
      }
    }
    const legacyProofCount = preDispatchRejections.length - structuredCount;
    const remainingCandidates = candidateIndices.filter((idx) => !excludedIndices.has(idx));
    if (structuredAllMatched && legacyProofCount === 1 && remainingCandidates.length === 1) {
      excludedIndices.add(remainingCandidates[0]);
    }
  }
  const remainingCandidateCount = candidateIndices.length - excludedIndices.size;
  const rawCaptureIssues = Array.isArray(subagentAccounting?.captureIssues)
    ? subagentAccounting.captureIssues.filter((issue) => typeof issue === "string" && issue)
    : [];
  const baseCaptureIssues = Array.isArray(subagentAccounting?.captureIssuesIgnoringPredispatchEmpty)
    ? subagentAccounting.captureIssuesIgnoringPredispatchEmpty.filter((issue) => typeof issue === "string" && issue)
    : rawCaptureIssues;
  const captureIssues = excludedIndices.size > 0 ? [...baseCaptureIssues] : [...rawCaptureIssues];
  if (excludedIndices.size > 0 && remainingCandidateCount > 0 && !captureIssues.includes("worker-session-empty")) {
    captureIssues.push("worker-session-empty");
  }
  let workerCaptureComplete = hasCaptureMetadata ? subagentAccounting.captureComplete === true : true;
  if (excludedIndices.size > 0) {
    const baseComplete =
      typeof subagentAccounting?.captureCompleteIgnoringPredispatchEmpty === "boolean"
        ? subagentAccounting.captureCompleteIgnoringPredispatchEmpty === true
        : remainingCandidateCount === 0
          ? workerCaptureComplete
          : false;
    workerCaptureComplete = baseComplete && remainingCandidateCount === 0;
  }
  const workerInputs = rawWorkerInputs.filter((_, index) => !excludedIndices.has(index));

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
      incomplete: worker.incomplete === true,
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
      incomplete: false,
      missingSession: true,
      source: "missing",
      modelSource: null,
    });
  }
  const workerCountMismatch = directCaptured > expectedFromSummary;

  const parentTokensKnownFinal = parent.tokens.known === true;
  const workersClean = workers.every(
    (worker) =>
      !worker.missingSession &&
      !worker.malformed &&
      !worker.truncated &&
      worker.incomplete !== true &&
      worker.unreadable !== true,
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
    if (
      worker.tokens.known === true &&
      !worker.missingSession &&
      !worker.malformed &&
      !worker.truncated &&
      worker.incomplete !== true &&
      worker.unreadable !== true
    ) {
      continue;
    }
    if (worker.missingSession) unknownReasons.push("worker-session-missing");
    else if (worker.malformed || worker.truncated) unknownReasons.push("worker-malformed");
    else if (worker.incomplete) unknownReasons.push("worker-session-incomplete");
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
    preDispatchRejections: rejectionsFromOrchestration,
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
