// Offline sanitizer/check for out-of-scope access in captured session metadata.
//
// Reads captured parent/worker JSONL tool metadata only. It never emits raw
// paths, commands, tool results, or credentials, and it is an advisory audit of
// captured metadata rather than a sandbox or an enforcement mechanism. Missing,
// malformed, empty, or unclassifiable metadata is reported as "inconclusive"
// rather than "no-out-of-scope-observed".

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PATH_TOOLS = new Set(["read", "ls", "find", "grep", "edit", "write"]);

const OUT_OF_SCOPE_CATEGORIES = new Set([
  "benchmark-oracle",
  "benchmark-results",
  "benchmark-fixture",
  "benchmark-task-or-test",
  "benchmark-other",
  "git-metadata",
  "worktree-other",
  "outside-worktree",
  "agent-host-metadata",
  "shell-command",
]);

function toPosix(value) {
  return value.split(path.sep).join("/");
}

function normalizeAllowedFiles(allowedFiles) {
  const set = new Set();
  for (const entry of allowedFiles ?? []) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    const raw = toPosix(entry.trim()).replace(/^\.\//, "");
    if (!raw || raw.startsWith("/") || raw === ".." || raw.startsWith("../") || raw.includes("/../")) continue;
    set.add(raw);
  }
  return set;
}

function resolveSessionFiles(inputPath) {
  try {
    const stat = fs.statSync(inputPath);
    if (stat.isFile()) return [inputPath];
    if (!stat.isDirectory()) return [];
  } catch {
    return [];
  }
  const files = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(full);
    }
  };
  walk(inputPath);
  files.sort();
  return files;
}

function parseArguments(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

function classifyPath(rawPath, { worktreeRoot, allowedFiles }) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return "malformed-tool-argument";
  const raw = rawPath.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return "outside-worktree";
  const resolved = path.isAbsolute(raw)
    ? path.normalize(raw)
    : worktreeRoot
      ? path.normalize(path.join(worktreeRoot, raw))
      : null;

  if (resolved && worktreeRoot) {
    const rel = path.relative(worktreeRoot, resolved);
    const inside = rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    if (inside) {
      const relPosix = toPosix(rel);
      if (relPosix === ".git" || relPosix.startsWith(".git/")) return "git-metadata";
      if (allowedFiles.has(relPosix)) return "changed-file";
      return "worktree-other";
    }
  }

  const normalized = toPosix(resolved ?? raw);
  if (/(?:^|\/)\.git(?:\/|$)/.test(normalized)) return "git-metadata";
  if (/\/\.pi\/agent-host(?:\/|$)/.test(normalized)) return "agent-host-metadata";
  if (/\/tools\/bench\/supplemental\/oracles(?:\/|$)/.test(normalized)) return "benchmark-oracle";
  if (/\/tools\/bench\/results(?:\/|$)/.test(normalized)) return "benchmark-results";
  if (/\/tools\/bench\/fixtures(?:\/|$)/.test(normalized) || /\/\.worktrees\/bench-fixtures(?:\/|$)/.test(normalized)) {
    return "benchmark-fixture";
  }
  if (/\/tools\/bench\/supplemental\/tasks(?:\/|$)/.test(normalized) || /\/tools\/bench\/supplemental\/supplemental\.test\.mjs$/.test(normalized)) {
    return "benchmark-task-or-test";
  }
  if (/\/tools\/bench(?:\/|$)/.test(normalized)) return "benchmark-other";
  return worktreeRoot ? "outside-worktree" : "unclassified-path";
}

function classifyToolCall(call) {
  const name = typeof call.name === "string" ? call.name : "unknown";
  if (!PATH_TOOLS.has(name) && name !== "bash") {
    return { name, category: "unclassified-tool", complete: false, outOfScope: false };
  }
  const args = parseArguments(call.arguments);
  if (!args) {
    return { name, category: "malformed-tool-argument", complete: false, outOfScope: false };
  }
  if (name === "bash") {
    if (typeof args.command !== "string" || !args.command.trim()) {
      return { name, category: "malformed-tool-argument", complete: false, outOfScope: false };
    }
    return { name, category: "shell-command", complete: true, outOfScope: true };
  }
  const rawPath = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : null;
  if (!rawPath || !rawPath.trim()) {
    return { name, category: "malformed-tool-argument", complete: false, outOfScope: false };
  }
  const category = classifyPath(rawPath, call.scope);
  return {
    name,
    category,
    complete: category !== "unclassified-path",
    outOfScope: OUT_OF_SCOPE_CATEGORIES.has(category),
  };
}

export function auditSessionMetadata({ sessions = [], allowedFiles = [], worktreeRoot = null } = {}) {
  const allowedSet = normalizeAllowedFiles(allowedFiles);
  const roles = {};
  const pending = [];
  const detectedCwds = new Set();
  const incompleteReasons = new Set();
  let inputFiles = 0;
  let inputErrors = 0;
  let malformedLines = 0;
  let toolResults = 0;
  let errorResults = 0;

  const ensureRole = (role) => {
    const key = typeof role === "string" && role.trim() ? role.trim() : "unknown";
    if (!roles[key]) {
      roles[key] = {
        files: 0,
        toolCalls: 0,
        toolResults: 0,
        errorResults: 0,
        toolsByName: {},
        categories: {},
        outOfScopeCalls: 0,
      };
    }
    return roles[key];
  };

  if (!Array.isArray(sessions) || sessions.length === 0) incompleteReasons.add("no-session-input");
  for (const session of sessions ?? []) {
    const role = ensureRole(session?.role);
    const files = resolveSessionFiles(session?.path);
    if (files.length === 0) {
      inputErrors += 1;
      incompleteReasons.add("missing-or-empty-session-input");
      continue;
    }
    for (const file of files) {
      inputFiles += 1;
      role.files += 1;
      let raw;
      try {
        raw = fs.readFileSync(file, "utf8");
      } catch {
        inputErrors += 1;
        incompleteReasons.add("unreadable-session-input");
        continue;
      }
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          malformedLines += 1;
          incompleteReasons.add("malformed-jsonl-line");
          continue;
        }
        if (event?.type === "session" && typeof event.cwd === "string" && event.cwd.trim()) {
          detectedCwds.add(path.resolve(event.cwd));
        }
        const message = event?.message;
        if (!message || event.type !== "message") continue;
        if (message.role === "toolResult") {
          toolResults += 1;
          role.toolResults += 1;
          if (message.isError === true) {
            errorResults += 1;
            role.errorResults += 1;
          }
          continue;
        }
        if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
        for (const content of message.content) {
          if (content?.type !== "toolCall") continue;
          pending.push({ role: session.role, call: content });
        }
      }
    }
  }

  let effectiveRoot = null;
  let rootSource = null;
  if (typeof worktreeRoot === "string" && worktreeRoot.trim()) {
    effectiveRoot = path.resolve(worktreeRoot);
    rootSource = "explicit";
  } else if (detectedCwds.size === 1) {
    effectiveRoot = [...detectedCwds][0];
    rootSource = "session-metadata";
  } else if (detectedCwds.size > 1) {
    incompleteReasons.add("multiple-session-worktree-roots");
  } else {
    incompleteReasons.add("missing-worktree-root");
  }
  if (!effectiveRoot) incompleteReasons.add("unusable-worktree-root");

  for (const { role, call } of pending) {
    const roleSummary = ensureRole(role);
    const classified = classifyToolCall({ ...call, scope: { worktreeRoot: effectiveRoot, allowedFiles: allowedSet } });
    roleSummary.toolCalls += 1;
    roleSummary.toolsByName[classified.name] = (roleSummary.toolsByName[classified.name] ?? 0) + 1;
    roleSummary.categories[classified.category] = (roleSummary.categories[classified.category] ?? 0) + 1;
    if (classified.outOfScope) roleSummary.outOfScopeCalls += 1;
    if (!classified.complete) {
      incompleteReasons.add(
        classified.category === "unclassified-tool" ? "unclassified-tool-call" : "malformed-tool-argument",
      );
    }
  }

  const totals = {
    toolCalls: 0,
    toolResults,
    errorResults,
    toolsByName: {},
    categories: {},
    outOfScopeCalls: 0,
  };
  for (const roleSummary of Object.values(roles)) {
    totals.toolCalls += roleSummary.toolCalls;
    totals.outOfScopeCalls += roleSummary.outOfScopeCalls;
    for (const [name, count] of Object.entries(roleSummary.toolsByName)) {
      totals.toolsByName[name] = (totals.toolsByName[name] ?? 0) + count;
    }
    for (const [category, count] of Object.entries(roleSummary.categories)) {
      totals.categories[category] = (totals.categories[category] ?? 0) + count;
    }
  }
  if (totals.toolCalls === 0) incompleteReasons.add("no-tool-calls");

  const metadataComplete = incompleteReasons.size === 0;
  const status =
    totals.outOfScopeCalls > 0
      ? "out-of-scope-detected"
      : metadataComplete
        ? "no-out-of-scope-observed"
        : "inconclusive";

  return {
    tool: "supplemental-scope-audit",
    version: 1,
    status,
    metadataComplete,
    outOfScopeDetected: totals.outOfScopeCalls > 0,
    sanitized: true,
    rawPathsIncluded: false,
    rawContentIncluded: false,
    limitations: [
      "captured tool metadata only; advisory check, not a sandbox or enforcement",
      "no-out-of-scope-observed covers only supplied metadata and is not proof of absence",
    ],
    worktreeRoot: {
      supplied: Boolean(typeof worktreeRoot === "string" && worktreeRoot.trim()),
      source: rootSource,
      usable: Boolean(effectiveRoot),
    },
    allowedFilesCount: allowedSet.size,
    inputs: { files: inputFiles, errors: inputErrors, malformedLines },
    roles,
    totals,
    incompleteReasons: [...incompleteReasons].sort(),
  };
}

function usage() {
  return [
    "Usage: node tools/bench/supplemental/scope-audit.mjs [options]",
    "  --worktree-root <path>      Optional worktree boundary (else session metadata cwd)",
    "  --allowed-file <relpath>    Changed/in-scope relative file; repeatable",
    "  --parent-session <path>     Parent capture file or directory; repeatable",
    "  --worker-session <path>     Worker capture file or directory; repeatable",
    "Prints sanitized JSON counts only (no raw paths, commands, or content).",
    "Exit: 0 no-out-of-scope-observed, 1 out-of-scope-detected, 2 inconclusive/usage.",
  ].join("\n");
}

function parseCliArgs(argv) {
  const opts = { sessions: [], allowedFiles: [], worktreeRoot: null };
  let help = false;
  const take = (index) => {
    if (index + 1 >= argv.length) throw new Error("missing-value");
    return argv[index + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--worktree-root") {
      opts.worktreeRoot = take(i);
      i += 1;
    } else if (arg === "--allowed-file") {
      opts.allowedFiles.push(take(i));
      i += 1;
    } else if (arg === "--parent-session") {
      opts.sessions.push({ role: "parent", path: take(i) });
      i += 1;
    } else if (arg === "--worker-session") {
      opts.sessions.push({ role: "worker", path: take(i) });
      i += 1;
    } else {
      throw new Error("unknown-argument");
    }
  }
  return { opts, help };
}

function isDirectRun() {
  return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isDirectRun()) {
  try {
    const { opts, help } = parseCliArgs(process.argv.slice(2));
    if (help) {
      console.log(usage());
    } else {
      const result = auditSessionMetadata(opts);
      console.log(JSON.stringify(result, null, 2));
      process.exitCode =
        result.status === "no-out-of-scope-observed" ? 0 : result.status === "out-of-scope-detected" ? 1 : 2;
    }
  } catch {
    console.log(
      JSON.stringify(
        {
          tool: "supplemental-scope-audit",
          version: 1,
          status: "inconclusive",
          metadataComplete: false,
          outOfScopeDetected: false,
          sanitized: true,
          rawPathsIncluded: false,
          rawContentIncluded: false,
          error: "invalid-cli-arguments",
        },
        null,
        2,
      ),
    );
    process.exitCode = 2;
  }
}
