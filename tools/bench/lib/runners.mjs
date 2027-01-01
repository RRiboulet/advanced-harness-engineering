import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseJsonlTolerant, summarizeEvents } from "./events.mjs";
import { scanSession } from "../skills.mjs";
import {
  SKILLS_ONLY_ARM,
  skillsOnlySandboxPath,
  validateLoadedSkillsOnlyManifest,
  validateSkillsOnlyModelArgs,
} from "./skills-only.mjs";

export const VALID_RUNNERS = ["pi", "claude", "copilot"];

function parseIsoMs(ts) {
  if (typeof ts !== "string" || !ts.trim()) return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

function summarizeClaude(records) {
  const toolCallsByName = Object.create(null);
  const toolDurations = Object.create(null);
  const pendingTools = new Map();
  const seenAssistantIds = new Set();

  let toolCallCount = 0;
  let toolResultCount = 0;
  let toolTimeMs = 0;
  let longestToolMs = 0;
  let assistantMessages = 0;
  let errors = 0;
  let lastAssistantText = "";
  let resultRecord = null;

  for (const record of records) {
    if (!record || typeof record !== "object") continue;

    if (record.type === "assistant") {
      const msgId = typeof record.message?.id === "string" && record.message.id ? record.message.id : null;
      if (msgId) {
        if (!seenAssistantIds.has(msgId)) {
          seenAssistantIds.add(msgId);
          assistantMessages++;
        }
      } else {
        assistantMessages++;
      }
      const content = Array.isArray(record.message?.content) ? record.message.content : [];
      const textParts = [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "text" && typeof block.text === "string") {
          textParts.push(block.text);
        } else if (block.type === "tool_use") {
          const name = typeof block.name === "string" && block.name ? block.name : "unknown";
          toolCallCount++;
          toolCallsByName[name] = (toolCallsByName[name] ?? 0) + 1;
          if (typeof block.id === "string" && block.id) {
            pendingTools.set(block.id, { name, timestamp: parseIsoMs(record.timestamp) });
          }
        }
      }
      const combinedText = textParts.join("");
      if (combinedText.trim()) lastAssistantText = combinedText;
      continue;
    }

    if (record.type === "user") {
      const content = Array.isArray(record.message?.content) ? record.message.content : [];
      const endMs = parseIsoMs(record.timestamp);
      for (const block of content) {
        if (!block || typeof block !== "object" || block.type !== "tool_result") continue;
        toolResultCount++;
        const started = typeof block.tool_use_id === "string" ? pendingTools.get(block.tool_use_id) : undefined;
        const name = started?.name ?? "unknown";
        const startMs = started?.timestamp ?? null;
        const durationMs = startMs !== null && endMs !== null && endMs >= startMs ? endMs - startMs : 0;
        toolDurations[name] = (toolDurations[name] ?? 0) + durationMs;
        toolTimeMs += durationMs;
        if (durationMs > longestToolMs) longestToolMs = durationMs;
        if (block.is_error === true) errors++;
      }
      continue;
    }

    if (record.type === "result") {
      resultRecord = record;
    }
  }

  const finalAnswer =
    typeof resultRecord?.result === "string" && resultRecord.result.length > 0
      ? resultRecord.result
      : lastAssistantText;

  const turns =
    typeof resultRecord?.num_turns === "number" && Number.isFinite(resultRecord.num_turns)
      ? resultRecord.num_turns
      : assistantMessages;

  let tokens = 0;
  if (resultRecord?.usage && typeof resultRecord.usage === "object") {
    const u = resultRecord.usage;
    tokens =
      (Number(u.input_tokens) || 0) +
      (Number(u.output_tokens) || 0) +
      (Number(u.cache_read_input_tokens) || 0) +
      (Number(u.cache_creation_input_tokens) || 0);
  } else if (resultRecord?.modelUsage && typeof resultRecord.modelUsage === "object") {
    for (const u of Object.values(resultRecord.modelUsage)) {
      if (!u || typeof u !== "object") continue;
      tokens +=
        (Number(u.inputTokens ?? u.input_tokens) || 0) +
        (Number(u.outputTokens ?? u.output_tokens) || 0) +
        (Number(u.cacheReadInputTokens ?? u.cache_read_input_tokens) || 0) +
        (Number(u.cacheCreationInputTokens ?? u.cache_creation_input_tokens) || 0);
    }
  }

  let freshTokens = null;
  let cachedTokens = null;
  let outputTokens = null;
  if (resultRecord?.usage && typeof resultRecord.usage === "object") {
    const u = resultRecord.usage;
    freshTokens = Number(u.input_tokens) || 0;
    cachedTokens = Number(u.cache_read_input_tokens) || 0;
    outputTokens = Number(u.output_tokens) || 0;
  } else if (resultRecord?.modelUsage && typeof resultRecord.modelUsage === "object") {
    let fresh = 0;
    let cached = 0;
    let output = 0;
    for (const u of Object.values(resultRecord.modelUsage)) {
      if (!u || typeof u !== "object") continue;
      fresh += Number(u.inputTokens ?? u.input_tokens) || 0;
      cached += Number(u.cacheReadInputTokens ?? u.cache_read_input_tokens) || 0;
      output += Number(u.outputTokens ?? u.output_tokens) || 0;
    }
    freshTokens = fresh;
    cachedTokens = cached;
    outputTokens = output;
  }

  const cost =
    typeof resultRecord?.total_cost_usd === "number" && Number.isFinite(resultRecord.total_cost_usd)
      ? resultRecord.total_cost_usd
      : 0;

  const aborted = Boolean(
    resultRecord?.is_error || (resultRecord?.stop_reason === "max_tokens" && !resultRecord?.result),
  );

  const subStats = resultRecord?.subagent_stats;
  const orchestration = {
    subagentSpawns: Number(subStats?.spawned) || 0,
    subagentSpawnsByRole:
      subStats?.by_type && typeof subStats.by_type === "object" ? subStats.by_type : {},
    subagentErrors: Number(subStats?.failed) || 0,
    delegationBlocks: 0,
  };

  return {
    toolCallCount,
    toolCallsByName,
    toolResultCount,
    toolDurations,
    toolTimeMs,
    longestToolMs,
    tokens,
    freshTokens,
    cachedTokens,
    outputTokens,
    cost,
    assistantMessages,
    turns,
    errors,
    aborted,
    finalAnswer,
    orchestration,
    skillLoads: {},
  };
}

function extractCopilotUsageTokens(records) {
  let shutdownRecord = null;
  let usageRecordTokens = 0;
  let sawUsageRecord = false;

  for (const record of records) {
    if (!record || typeof record !== "object") continue;
    if (record.type === "session.shutdown") {
      shutdownRecord = record;
    } else if (record.type === "session.usage_record") {
      const u = record.data?.usage;
      if (u && typeof u === "object") {
        sawUsageRecord = true;
        usageRecordTokens +=
          (Number(u.inputTokens) || 0) +
          (Number(u.outputTokens) || 0) +
          (Number(u.cacheReadTokens) || 0) +
          (Number(u.cacheWriteTokens) || 0);
      }
    }
  }

  const modelMetrics =
    shutdownRecord?.data?.modelMetrics ?? shutdownRecord?.data?.accountingSnapshot?.modelMetrics;
  if (modelMetrics && typeof modelMetrics === "object") {
    const entries = Object.values(modelMetrics);
    if (entries.length > 0) {
      let total = 0;
      for (const entry of entries) {
        const u = entry?.usage;
        if (!u || typeof u !== "object") continue;
        total +=
          (Number(u.inputTokens) || 0) +
          (Number(u.outputTokens) || 0) +
          (Number(u.cacheReadTokens) || 0) +
          (Number(u.cacheWriteTokens) || 0);
      }
      return total;
    }
  }

  return sawUsageRecord ? usageRecordTokens : null;
}

function summarizeCopilot(records, options = {}) {
  const toolCallsByName = Object.create(null);
  const toolDurations = Object.create(null);
  const pendingTools = new Map();
  const fallbackToolRequests = [];

  let toolCallCount = 0;
  let toolResultCount = 0;
  let toolTimeMs = 0;
  let longestToolMs = 0;
  let assistantMessages = 0;
  let turnStartCount = 0;
  let turnEndCount = 0;
  let errors = 0;
  let finalAnswer = "";
  let sawToolExecutionStart = false;
  let resultRecord = null;
  let sessionStartId = null;

  for (const record of records) {
    if (!record || typeof record !== "object") continue;

    if (record.type === "session.start") {
      if (typeof record.data?.sessionId === "string" && record.data.sessionId) {
        sessionStartId = record.data.sessionId;
      }
      continue;
    }

    if (record.type === "assistant.turn_start") {
      turnStartCount++;
      continue;
    }

    if (record.type === "assistant.turn_end") {
      turnEndCount++;
      continue;
    }

    if (record.type === "assistant.message") {
      assistantMessages++;
      const data = record.data ?? {};
      if (typeof data.content === "string" && data.content.trim()) {
        finalAnswer = data.content;
      }
      if (Array.isArray(data.toolRequests)) {
        for (const req of data.toolRequests) {
          if (!req || typeof req !== "object") continue;
          const name =
            typeof req.name === "string" && req.name
              ? req.name
              : typeof req.toolName === "string" && req.toolName
                ? req.toolName
                : "unknown";
          fallbackToolRequests.push(name);
        }
      }
      continue;
    }

    if (record.type === "tool.execution_start") {
      sawToolExecutionStart = true;
      const data = record.data ?? {};
      const name =
        typeof data.toolName === "string" && data.toolName
          ? data.toolName
          : typeof data.name === "string" && data.name
            ? data.name
            : "unknown";
      toolCallCount++;
      toolCallsByName[name] = (toolCallsByName[name] ?? 0) + 1;
      if (typeof data.toolCallId === "string" && data.toolCallId) {
        pendingTools.set(data.toolCallId, { name, timestamp: parseIsoMs(record.timestamp) });
      }
      continue;
    }

    if (record.type === "tool.execution_complete") {
      toolResultCount++;
      const data = record.data ?? {};
      const started = typeof data.toolCallId === "string" ? pendingTools.get(data.toolCallId) : undefined;
      const name =
        started?.name ??
        (typeof data.toolName === "string" && data.toolName
          ? data.toolName
          : typeof data.name === "string" && data.name
            ? data.name
            : "unknown");
      const startMs = started?.timestamp ?? null;
      const endMs = parseIsoMs(record.timestamp);
      const durationMs = startMs !== null && endMs !== null && endMs >= startMs ? endMs - startMs : 0;
      toolDurations[name] = (toolDurations[name] ?? 0) + durationMs;
      toolTimeMs += durationMs;
      if (durationMs > longestToolMs) longestToolMs = durationMs;
      if (data.success === false) errors++;
      continue;
    }

    if (record.type === "result") {
      resultRecord = record;
    }
  }

  if (!sawToolExecutionStart && fallbackToolRequests.length > 0) {
    for (const name of fallbackToolRequests) {
      toolCallCount++;
      toolCallsByName[name] = (toolCallsByName[name] ?? 0) + 1;
    }
  }

  const turns =
    turnEndCount > 0 ? turnEndCount : turnStartCount > 0 ? turnStartCount : assistantMessages;

  let tokens = extractCopilotUsageTokens(records);
  if (tokens === null) {
    const sessionId =
      (typeof resultRecord?.sessionId === "string" && resultRecord.sessionId) || sessionStartId;
    if (sessionId && path.basename(sessionId) === sessionId) {
      const homeDir = options.homeDir || os.homedir();
      const eventsPath = path.join(homeDir, ".copilot", "session-state", sessionId, "events.jsonl");
      if (fs.existsSync(eventsPath)) {
        const sessionParsed = parseJsonlTolerant(fs.readFileSync(eventsPath, "utf8"));
        tokens = extractCopilotUsageTokens(sessionParsed.records);
      }
    }
  }

  return {
    toolCallCount,
    toolCallsByName,
    toolResultCount,
    toolDurations,
    toolTimeMs,
    longestToolMs,
    tokens: typeof tokens === "number" && Number.isFinite(tokens) ? tokens : 0,
    freshTokens: null,
    cachedTokens: null,
    outputTokens: null,
    cost: 0,
    assistantMessages,
    turns,
    errors,
    aborted: Boolean(resultRecord && resultRecord.exitCode !== 0),
    finalAnswer,
    orchestration: {
      subagentSpawns: 0,
      subagentSpawnsByRole: {},
      subagentErrors: 0,
      delegationBlocks: 0,
    },
    skillLoads: {},
  };
}

export const RUNNERS = {
  pi: {
    name: "pi",
    binary: "pi",
    normalizeModel(m) {
      return m;
    },
    buildArgs({ model, prompt, worktree, arm, sessionDir, skillsOnly }) {
      if (arm === SKILLS_ONLY_ARM) {
        const validated = validateLoadedSkillsOnlyManifest(skillsOnly);
        if (!validated.ok) {
          throw new Error(`skills-only arm requires a valid frozen skills manifest (${validated.reason})`);
        }
        const args = [
          "--mode",
          "json",
          ...(worktree ? ["--approve"] : []),
          "--no-extensions",
          "--no-skills",
          "--no-mcp",
          ...validated.manifest.availableSkills.flatMap((skill) => [
            "--skill",
            skillsOnlySandboxPath(skill.id),
          ]),
          "--model",
          model,
          "--session-dir",
          sessionDir,
          prompt,
        ];
        const exposure = validateSkillsOnlyModelArgs(args, validated.manifest);
        if (!exposure.ok) {
          throw new Error(`skills-only arm exposure rejected (${exposure.reason})`);
        }
        return args;
      }
      return [
        "--mode",
        "json",
        ...(worktree ? ["--approve"] : []),
        ...(arm === "vanilla" ? ["--no-extensions", "--no-skills", "--no-mcp"] : []),
        "--model",
        model,
        "--session-dir",
        sessionDir,
        prompt,
      ];
    },
    summarize(records) {
      const summary = summarizeEvents(records);
      const { skillLoads } = scanSession(records);
      return { ...summary, skillLoads };
    },
  },

  claude: {
    name: "claude",
    binary: "claude",
    normalizeModel(m) {
      return m;
    },
    buildArgs({ model, prompt, worktree, arm }) {
      if (arm === SKILLS_ONLY_ARM) {
        throw new Error("skills-only arm is only supported by the pi runner");
      }
      // Note: Do NOT pass --bare for vanilla; --bare skips ~/.claude/settings.json
      // and breaks apiKeyHelper auth in this environment.
      // Use --disable-slash-commands + --strict-mcp-config instead.
      return [
        "-p",
        prompt,
        "--output-format",
        "stream-json",
        "--verbose",
        ...(worktree ? ["--dangerously-skip-permissions"] : []),
        ...(arm === "vanilla" ? ["--disable-slash-commands", "--strict-mcp-config"] : []),
        "--model",
        model,
      ];
    },
    summarize: summarizeClaude,
  },

  copilot: {
    name: "copilot",
    binary: "copilot",
    normalizeModel(m) {
      return m;
    },
    buildArgs({ model, prompt, worktree, arm }) {
      if (arm === SKILLS_ONLY_ARM) {
        throw new Error("skills-only arm is only supported by the pi runner");
      }
      // copilot --help has no --no-extensions/--no-skills/--no-mcp flags;
      // --disable-builtin-mcps disables built-in MCP servers while keeping AGENTS.md
      // (do NOT pass --no-custom-instructions, which disables AGENTS.md).
      return [
        "-p",
        prompt,
        "--output-format",
        "json",
        ...(worktree ? ["--allow-all"] : []),
        ...(arm === "vanilla" ? ["--disable-builtin-mcps"] : []),
        "--model",
        model,
      ];
    },
    summarize: summarizeCopilot,
  },
};

export function getRunner(name = "pi") {
  const runner = RUNNERS[name];
  if (!runner) {
    throw new Error(`invalid --runner "${name}": expected one of ${VALID_RUNNERS.join(", ")}`);
  }
  return runner;
}
