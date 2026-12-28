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
