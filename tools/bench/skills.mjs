#!/usr/bin/env node
// Per-skill load counts from recorded sessions. Ticket 05's prune needs to know
// which SKILL.md files were actually read, not just how many loads happened.
//
//   node tools/bench/skills.mjs
//   node tools/bench/skills.mjs --agent-dir ~/.pi/agent --since 2026-10-31
//   node tools/bench/skills.mjs --json
//
// A load is a `read`/`edit`/`write` tool call whose path names
// `/skills/<name>/`, a bash command that mentions `skills/<name>/SKILL.md`,
// or a `codemode` script/result (`arguments.code` or `details.calls`) that
// references `skills/<name>/SKILL.md` or `skills/<name>/references/`.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

function usage() {
  console.log(`usage: node tools/bench/skills.mjs [options]

  --agent-dir <dir>   default $PI_CODING_AGENT_DIR or ~/.pi/agent
  --all               scan ~/.pi/agent and every ~/.pi/agent-* directory
  --since <date>      only sessions whose first line is on/after YYYY-MM-DD
  --json              machine-readable output
`);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      return value;
    };
    if (arg === "--agent-dir") args.agentDir = next();
    else if (arg === "--all") args.all = true;
    else if (arg === "--since") {
      args.since = next();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(args.since)) throw new Error("--since must be YYYY-MM-DD");
    }
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function* walk(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) yield full;
  }
}

const SKILL_PATH = /(?:^|\/)skills\/([a-zA-Z0-9._-]+)\//;
const SKILL_IN_COMMAND = /(?:^|["'`\s/])skills\/([a-zA-Z0-9._-]+)\/SKILL\.md/g;
const SKILL_IN_CODE = /(?:^|["'`\s/])skills\/([a-zA-Z0-9._-]+)\/(?:SKILL\.md|references\/)/g;

function scanTextForSkills(text, names) {
  if (typeof text !== "string" || !text) return;
  for (const m of text.matchAll(SKILL_IN_CODE)) names.add(m[1]);
  for (const m of text.matchAll(SKILL_IN_COMMAND)) names.add(m[1]);
}

/** Skill directories named by one tool call, deduplicated. */
export function skillsInToolCall(call) {
  const names = new Set();
  const args = call?.arguments ?? {};
  const filePath = typeof args.path === "string" ? args.path : "";
  const match = filePath.match(SKILL_PATH);
  if (match) names.add(match[1]);
  const command = typeof args.command === "string" ? args.command : "";
  for (const commandMatch of command.matchAll(SKILL_IN_COMMAND)) names.add(commandMatch[1]);
  if (typeof args.code === "string") scanTextForSkills(args.code, names);
  return [...names];
}

function getNestedCalls(message) {
  if (Array.isArray(message?.nestedCalls?.calls)) return message.nestedCalls.calls;
  if (Array.isArray(message?.nestedCalls)) return message.nestedCalls;
  if (Array.isArray(message?.details?.nestedCalls?.calls)) return message.details.nestedCalls.calls;
  if (Array.isArray(message?.details?.nestedCalls)) return message.details.nestedCalls;
  if (Array.isArray(message?.details?.calls)) return message.details.calls;
  return [];
}

function skillsInToolResult(message) {
  if (message?.isError === true || message?.status === "error") return [];
  const calls = getNestedCalls(message);
  if (calls.length === 0) return [];
  const previewCalls = Array.isArray(message?.details?.calls) ? message.details.calls : [];
  const previewById = new Map();
  for (const p of previewCalls) {
    if (p && typeof p === "object" && typeof p.id === "string" && p.id) {
      previewById.set(p.id, p);
    }
  }
  const names = new Set();
  for (let idx = 0; idx < calls.length; idx++) {
    const entry = calls[idx];
    if (!entry || typeof entry !== "object") continue;
    if (entry.isError === true || entry.status === "error" || entry.status === "unfinished" || entry.ok === false) continue;
    let rawArgs = entry.arguments ?? entry.args;
    if (rawArgs === undefined && typeof entry.argumentsBytes === "number") {
      const hasId = typeof entry.id === "string" && entry.id.length > 0;
      const preview = hasId ? previewById.get(entry.id) : previewCalls[idx];
      if (preview && preview.isError !== true && preview.status !== "error" && preview.status !== "unfinished" && preview.ok !== false) {
        rawArgs = preview.arguments ?? preview.args;
      }
    }
    if (rawArgs && typeof rawArgs === "object") {
      for (const name of skillsInToolCall({ arguments: rawArgs })) {
        names.add(name);
      }
    } else if (typeof rawArgs === "string") {
      try {
        const parsed = JSON.parse(rawArgs);
        if (parsed && typeof parsed === "object") {
          for (const name of skillsInToolCall({ arguments: parsed })) {
            names.add(name);
          }
        }
      } catch {
        // Pi truncates long JSON args; fall back to text scan only when JSON.parse throws.
        const toolName = entry.name ?? entry.toolName ?? entry.tool;
        if (toolName === "bash") {
          for (const m of rawArgs.matchAll(SKILL_IN_COMMAND)) names.add(m[1]);
        } else {
          scanTextForSkills(rawArgs, names);
        }
      }
    }
    if (typeof entry.path === "string") {
      const m = entry.path.match(SKILL_PATH);
      if (m) names.add(m[1]);
    }
  }
  return [...names];
}

/** Scan a session (JSONL string, array of lines, or array of parsed records) for skill loads. */
export function scanSession(input) {
  const items = typeof input === "string" ? input.split("\n") : Array.isArray(input) ? input : [];
  const perSkill = new Map();
  const skillLoads = Object.create(null);
  const seenByCallId = new Map();
  const seenInTurn = new Set();
  let loads = 0;

  for (const item of items) {
    let record;
    if (typeof item === "string") {
      if (!item.trim()) continue;
      try {
        record = JSON.parse(item);
      } catch {
        continue;
      }
    } else if (item && typeof item === "object") {
      record = item;
    } else {
      continue;
    }

    if (record.type === "turn_end") {
      seenInTurn.clear();
      continue;
    }
    if (record.type !== "message" && record.type !== "message_end") continue;
    const message = record.message;
    if (!message || typeof message !== "object") continue;

    if (message.role === "assistant") {
      seenInTurn.clear();
      for (const block of message.content ?? []) {
        if (block?.type !== "toolCall") continue;
        const callSet = block.id ? (seenByCallId.get(block.id) ?? new Set()) : null;
        for (const name of skillsInToolCall(block)) {
          if (callSet && callSet.has(name)) continue;
          if (callSet) callSet.add(name);
          seenInTurn.add(name);
          perSkill.set(name, (perSkill.get(name) ?? 0) + 1);
          skillLoads[name] = (skillLoads[name] ?? 0) + 1;
          loads++;
        }
        if (block.id && callSet) seenByCallId.set(block.id, callSet);
      }
      continue;
    }

    if (message.role === "toolResult") {
      const callSet = message.toolCallId ? seenByCallId.get(message.toolCallId) : null;
      for (const name of skillsInToolResult(message)) {
        if (callSet) {
          if (callSet.has(name)) continue;
          callSet.add(name);
        } else if (seenInTurn.has(name)) {
          continue;
        }
        seenInTurn.add(name);
        perSkill.set(name, (perSkill.get(name) ?? 0) + 1);
        skillLoads[name] = (skillLoads[name] ?? 0) + 1;
        loads++;
      }
    }
  }

  return { loads, perSkill, skillLoads };
}

export function scanAgentDir(agentDir, { since } = {}) {
  const sessionsRoot = path.join(agentDir, "sessions");
  const perSkill = new Map();
  const perSession = new Map();
  let sessions = 0;
  let loads = 0;

  for (const file of walk(sessionsRoot)) {
    let content;
    let first;
    try {
      content = fs.readFileSync(file, "utf8");
      first = JSON.parse(content.split("\n", 1)[0]);
    } catch {
      continue;
    }
    if (since && String(first.timestamp ?? "").slice(0, 10) < since) continue;
    sessions++;
    const session = scanSession(content);
    loads += session.loads;
    for (const [name, count] of session.perSkill) {
      perSkill.set(name, (perSkill.get(name) ?? 0) + count);
      perSession.set(name, (perSession.get(name) ?? 0) + 1);
    }
  }

  const rows = [...perSkill.entries()]
    .map(([skill, count]) => ({ skill, loads: count, sessions: perSession.get(skill) ?? 0 }))
    .sort((a, b) => b.loads - a.loads || a.skill.localeCompare(b.skill));
  return { sessions, loads, skills: rows };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }

  let dirs;
  if (args.all) {
    const piRoot = path.join(os.homedir(), ".pi");
    dirs = fs
      .readdirSync(piRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && (entry.name === "agent" || entry.name.startsWith("agent-")))
      .map((entry) => path.join(piRoot, entry.name));
  } else {
    dirs = [args.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent")];
  }

  const merged = new Map();
  let sessions = 0;
  let loads = 0;
  const perDir = [];
  for (const agentDir of dirs) {
    const result = scanAgentDir(agentDir, { since: args.since });
    perDir.push({ agentDir, sessions: result.sessions, loads: result.loads });
    sessions += result.sessions;
    loads += result.loads;
    for (const row of result.skills) {
      const current = merged.get(row.skill) ?? { skill: row.skill, loads: 0, sessions: 0 };
      current.loads += row.loads;
      current.sessions += row.sessions;
      merged.set(row.skill, current);
    }
  }
  const rows = [...merged.values()].sort((a, b) => b.loads - a.loads || a.skill.localeCompare(b.skill));
  const result = { sessions, loads, skills: rows, dirs: perDir };

  if (args.json) {
    console.log(JSON.stringify({ ...result }, null, 2));
    return;
  }
  console.log(`agent dirs: ${perDir.map((d) => d.agentDir).join(", ")}`);
  console.log(`sessions: ${result.sessions}   skill loads: ${result.loads}`);
  console.log("");
  console.log("skill                 loads  sessions");
  console.log("--------------------  -----  --------");
  for (const row of result.skills) {
    console.log(`${row.skill.padEnd(20)}  ${String(row.loads).padStart(5)}  ${String(row.sessions).padStart(8)}`);
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return import.meta.url === `file://${process.argv[1]}`;
  }
})();

if (isMain) {
  try {
    main();
  } catch (err) {
    console.error(`skills: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
