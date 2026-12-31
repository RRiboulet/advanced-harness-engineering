// Trusted-host review transport for the isolated benchmark workflow.
//
// This module is deliberately library-only (no CLI entry point). It spawns a
// fresh, independent `/usr/bin/pi` JSON-mode process for reviewer and
// security-reviewer verdicts, with a fresh empty cwd/profile, no tools,
// extensions, skills, prompt templates, context files, sessions, retries,
// inherited host model env, or signing keys. Provider auth is the only host
// state copied into the fresh profile (xai credential only), plus an explicit
// XAI_API_KEY from the trusted host environment.
//
// Every attempted dispatch is gated by the caller's trusted accounting hooks:
// `reserve(request)` must return a nonempty reservation string before spawn,
// and `settle({reservation,tokens,sessionId,model,role,ok})` must return true
// before any verdict is released. Parse/process/identity/usage/verdict errors
// fail closed; tokens are null when usage is unknown.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const childProcess = require("node:child_process");

export const PI_BINARY = "/usr/bin/pi";
export const GROK_REVIEW_ROLES = Object.freeze(["reviewer", "security-reviewer"]);
export const GROK_PINNED_MODEL = "xai/grok-4.7";
export const GROK_PINNED_PROVIDER = "xai";
export const GROK_PINNED_MODEL_ID = "grok-4.7";
export const GROK_PINNED_THINKING = "high";

const SHA256_RE = /^[0-9a-f]{64}$/;
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_AUTH_BYTES = 1024 * 1024;
const CHILD_TIMEOUT_MS = 180_000;
const CHILD_SETTINGS = Object.freeze({
  retry: {
    enabled: false,
    maxRetries: 0,
    provider: { maxRetries: 0 },
  },
  compaction: { enabled: false },
  cacheWarming: "off",
});
const VERDICT_KEYS = Object.freeze([
  "nonce",
  "resultSha256",
  "workspaceDigest",
  "role",
  "decision",
]);

function safeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonemptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function isSafeScalar(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 4096 &&
    !value.includes("\0") &&
    !value.includes("\n") &&
    !value.includes("\r")
  );
}

// Pi resolves auth.json credential values and models.json config values with
// resolveConfigValue(), where a leading "!" executes a shell command. The
// trusted child transport must never forward such a credential source.
function containsShellCredentialSource(value, depth = 0) {
  if (depth > 8) return true;
  if (typeof value === "string") return value.startsWith("!");
  if (Array.isArray(value)) return value.some((item) => containsShellCredentialSource(item, depth + 1));
  if (isRecord(value)) {
    return Object.values(value).some((item) => containsShellCredentialSource(item, depth + 1));
  }
  return false;
}

function validateRequest(request) {
  if (!isRecord(request)) throw safeError("invalid-request", "dispatch request must be an object");
  const { role, model, nonce, resultSha256, workspaceDigest, prompt } = request;
  if (!GROK_REVIEW_ROLES.includes(role)) {
    throw safeError("invalid-role", "role must be reviewer or security-reviewer");
  }
  if (model !== GROK_PINNED_MODEL) {
    throw safeError("invalid-model", "model must be the pinned xai/grok-4.7");
  }
  if (!isSafeScalar(nonce) || nonce.trim() !== nonce || nonce.length > 256) {
    throw safeError("invalid-nonce", "nonce must be a nonempty safe scalar string");
  }
  if (typeof resultSha256 !== "string" || !SHA256_RE.test(resultSha256)) {
    throw safeError("invalid-result-sha256", "resultSha256 must be a lowercase SHA-256 hex digest");
  }
  if (typeof workspaceDigest !== "string" || !SHA256_RE.test(workspaceDigest)) {
    throw safeError("invalid-workspace-digest", "workspaceDigest must be a lowercase SHA-256 hex digest");
  }
  if (!isNonemptyString(prompt)) {
    throw safeError("invalid-prompt", "prompt must be a nonempty string");
  }
  return { role, model, nonce, resultSha256, workspaceDigest, prompt };
}

function buildPrompt(request) {
  const schema = `Return ONLY a single strict JSON object and nothing else. Exact schema (no extra keys, no markdown, no prose):\n` +
    `{"nonce":${JSON.stringify(request.nonce)},"resultSha256":${JSON.stringify(request.resultSha256)},"workspaceDigest":${JSON.stringify(request.workspaceDigest)},"role":${JSON.stringify(request.role)},"decision":"approve"|"reject"}\n` +
    `The nonce, resultSha256, workspaceDigest, and role must match those values exactly. decision must be exactly "approve" or "reject".`;
  return `${request.prompt}\n\n${schema}`;
}

function resolveTrustedProfileDir() {
  const envDir = process.env.PI_CODING_AGENT_DIR;
  if (typeof envDir === "string" && envDir.trim()) {
    if (!path.isAbsolute(envDir.trim())) {
      throw safeError("invalid-trusted-profile", "trusted PI_CODING_AGENT_DIR must be absolute");
    }
    return path.resolve(envDir.trim());
  }
  return path.join(os.homedir(), ".pi", "agent");
}

function seedProviderAuth(profileDir) {
  const trustedDir = resolveTrustedProfileDir();
  const authPath = path.join(trustedDir, "auth.json");
  let lstat;
  try {
    lstat = fs.lstatSync(authPath);
  } catch (err) {
    if (err?.code === "ENOENT") return;
    throw safeError("trusted-auth-unreadable", "trusted provider auth cannot be inspected");
  }
  let stat = lstat;
  if (lstat.isSymbolicLink()) {
    try {
      stat = fs.statSync(authPath);
    } catch {
      throw safeError("trusted-auth-unreadable", "trusted provider auth target cannot be inspected");
    }
  }
  if (!stat.isFile() || stat.size > MAX_AUTH_BYTES) {
    throw safeError("trusted-auth-invalid", "trusted provider auth must be a bounded regular file");
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(authPath, "utf8"));
  } catch {
    throw safeError("trusted-auth-invalid", "trusted provider auth is not valid JSON");
  }
  if (!isRecord(parsed)) throw safeError("trusted-auth-invalid", "trusted provider auth must be an object");
  const xai = parsed.xai;
  if (xai === undefined) return;
  if (!isRecord(xai)) throw safeError("trusted-auth-invalid", "trusted xai credential must be an object");
  if (containsShellCredentialSource(xai)) {
    throw safeError(
      "trusted-auth-shell-credential",
      "trusted xai credential must not use a shell (!) credential source",
    );
  }
  fs.writeFileSync(path.join(profileDir, "auth.json"), JSON.stringify({ xai }), {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
}

function seedChildSettings(profileDir) {
  // Pi 1.12.0's bundled catalog already includes xai/grok-4.7, so the fresh
  // profile intentionally gets no models.json (host endpoints or code are
  // never copied and no custom model entry is substituted).
  fs.writeFileSync(
    path.join(profileDir, "settings.json"),
    JSON.stringify(CHILD_SETTINGS),
    { encoding: "utf8", mode: 0o600, flag: "wx" },
  );
}

function buildChildEnv({ home, tmp, profileDir }) {
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: home,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    LC_CTYPE: "C.UTF-8",
    TZ: "UTC",
    PI_CODING_AGENT_DIR: profileDir,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
  };
  const xaiApiKey = process.env.XAI_API_KEY;
  if (typeof xaiApiKey === "string" && xaiApiKey.length > 0) {
    if (xaiApiKey.startsWith("!")) {
      throw safeError(
        "trusted-env-shell-credential",
        "trusted XAI_API_KEY must not use a shell (!) credential source",
      );
    }
    if (isSafeScalar(xaiApiKey)) env.XAI_API_KEY = xaiApiKey;
  }
  return env;
}

function buildPiArgs() {
  return [
    "--mode",
    "json",
    "-p",
    "--no-tools",
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    "--no-session",
    "--no-approve",
    "--model",
    GROK_PINNED_MODEL,
    "--thinking",
    GROK_PINNED_THINKING,
  ];
}

function extractSessionIdBestEffort(stdout) {
  if (typeof stdout !== "string") return null;
  const newline = stdout.indexOf("\n");
  const firstLine = (newline === -1 ? stdout : stdout.slice(0, newline)).replace(/\r$/, "");
  if (!firstLine.trim()) return null;
  let record;
  try {
    record = JSON.parse(firstLine);
  } catch {
    return null;
  }
  if (!isRecord(record) || record.type !== "session" || record.version !== 3) return null;
  if (typeof record.id !== "string" || !SESSION_ID_RE.test(record.id)) return null;
  return record.id;
}

function runPiChild({ args, cwd, env, prompt }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = childProcess.spawn(PI_BINARY, args, {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      resolve({ spawnError: error, code: null, signal: null, stdout: "", stderr: "" });
      return;
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let totalBytes = 0;
    let done = false;
    let spawnError = null;
    let exitInfo = null;
    let exitTimer = null;
    let timeoutTimer = null;

    const finish = () => {
      if (done) return;
      done = true;
      if (exitTimer) clearTimeout(exitTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      resolve({
        spawnError,
        code: exitInfo ? exitInfo.code : null,
        signal: exitInfo ? exitInfo.signal : null,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    };

    const abortChild = (error) => {
      if (done) return;
      if (!spawnError) spawnError = error;
      try {
        child.kill?.("SIGKILL");
      } catch {
        // Best effort kill only; finishing still bounds the dispatch.
      }
      finish();
    };

    const onData = (chunks) => (chunk) => {
      if (done) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      totalBytes += buffer.length;
      if (totalBytes > MAX_OUTPUT_BYTES) {
        abortChild(safeError("pi-output-limit", "pi output exceeded the transport bound"));
        return;
      }
      chunks.push(buffer);
    };

    child.stdout?.on?.("data", onData(stdoutChunks));
    child.stderr?.on?.("data", onData(stderrChunks));
    timeoutTimer = setTimeout(() => {
      abortChild(safeError("pi-timeout", "pi dispatch exceeded the time limit"));
    }, CHILD_TIMEOUT_MS);
    child.once?.("error", (error) => {
      if (!spawnError) spawnError = error;
      finish();
    });
    child.once?.("exit", (code, signal) => {
      exitInfo = { code, signal };
      // Real children close stdio before `close`; mocks commonly emit `exit`
      // only, so allow a short fallback without losing buffered data.
      exitTimer = setTimeout(finish, 25);
      exitTimer.unref?.();
    });
    child.once?.("close", (code, signal) => {
      exitInfo = { code, signal };
      finish();
    });

    try {
      if (!child.stdin || typeof child.stdin.end !== "function") {
        throw safeError("pi-stdin-unavailable", "pi stdin pipe is unavailable");
      }
      child.stdin.on?.("error", (error) => {
        if (!spawnError) spawnError = error;
        finish();
      });
      child.stdin.end(prompt, "utf8");
    } catch (error) {
      spawnError = error;
      finish();
    }
  });
}

function validateAssistantMessage(message) {
  if (!isRecord(message) || message.role !== "assistant") {
    throw safeError("assistant-missing", "final assistant message is missing");
  }
  if (message.provider !== GROK_PINNED_PROVIDER || message.model !== GROK_PINNED_MODEL_ID) {
    throw safeError("assistant-identity-mismatch", "assistant identity must be xai/grok-4.7");
  }
  if (message.responseModel !== undefined && message.responseModel !== GROK_PINNED_MODEL_ID) {
    throw safeError("assistant-response-model-mismatch", "assistant response model must match the pinned model");
  }
  if (message.thinkingLevel !== GROK_PINNED_THINKING) {
    throw safeError("assistant-thinking-mismatch", "assistant thinking level must be high");
  }
  if (message.stopReason !== "stop") {
    throw safeError("assistant-not-complete", "assistant message did not stop normally");
  }
  if (typeof message.errorMessage === "string" && message.errorMessage.trim()) {
    throw safeError("assistant-error", "assistant message contains an error");
  }
  if (!Array.isArray(message.content) || message.content.length === 0) {
    throw safeError("assistant-content-invalid", "assistant content is missing");
  }
  const textParts = [];
  for (const block of message.content) {
    if (!isRecord(block)) throw safeError("assistant-content-invalid", "assistant content block is invalid");
    if (block.type === "thinking") continue;
    if (block.type === "text") {
      if (typeof block.text !== "string") {
        throw safeError("assistant-content-invalid", "assistant text block is invalid");
      }
      textParts.push(block.text);
      continue;
    }
    throw safeError("assistant-tool-or-unknown-content", "assistant content may only contain thinking and text");
  }
  if (textParts.length === 0) throw safeError("assistant-text-missing", "assistant final text is missing");
  const usage = message.usage;
  if (!isRecord(usage) || !Number.isSafeInteger(usage.totalTokens) || usage.totalTokens <= 0) {
    throw safeError("assistant-usage-invalid", "assistant usage.totalTokens must be a positive integer");
  }
  for (const field of ["input", "output", "cacheRead", "cacheWrite"]) {
    if (usage[field] !== undefined) {
      if (!Number.isFinite(usage[field]) || usage[field] < 0) {
        throw safeError("assistant-usage-invalid", "assistant usage contains an invalid count");
      }
    }
  }
  return { text: textParts.join(""), tokens: usage.totalTokens };
}

function parseVerdict(text, request) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    throw safeError("verdict-not-json-object", "assistant final text must be one strict JSON object");
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw safeError("verdict-invalid-json", "assistant final text is not valid JSON");
  }
  if (!isRecord(parsed)) throw safeError("verdict-not-object", "verdict must be a JSON object");
  const keys = Object.keys(parsed);
  if (keys.length !== VERDICT_KEYS.length || !VERDICT_KEYS.every((key) => Object.hasOwn(parsed, key))) {
    throw safeError("verdict-schema-mismatch", "verdict keys must match the strict schema exactly");
  }
  if (
    parsed.nonce !== request.nonce ||
    parsed.resultSha256 !== request.resultSha256 ||
    parsed.workspaceDigest !== request.workspaceDigest ||
    parsed.role !== request.role
  ) {
    throw safeError("verdict-binding-mismatch", "verdict bindings do not match the dispatch request");
  }
  if (parsed.decision !== "approve" && parsed.decision !== "reject") {
    throw safeError("verdict-decision-invalid", "decision must be exactly approve or reject");
  }
  return parsed.decision;
}

export function parsePiReviewStream(text, { request, cwd = null } = {}) {
  if (typeof text !== "string" || !text.trim()) {
    throw safeError("pi-stream-empty", "pi JSON stream is empty");
  }
  const rawLines = text.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  if (rawLines.length === 0) throw safeError("pi-stream-empty", "pi JSON stream is empty");

  const records = rawLines.map((rawLine, index) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.trim()) throw safeError("pi-stream-blank-line", `blank JSONL line at ${index + 1}`);
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      throw safeError("pi-stream-invalid-json", `invalid JSON at line ${index + 1}`);
    }
    if (!isRecord(value)) throw safeError("pi-stream-not-object", `JSONL record at line ${index + 1} is not an object`);
    return value;
  });

  const header = records[0];
  if (header.type !== "session") throw safeError("session-header-missing", "first record must be the session header");
  if (header.version !== 3) throw safeError("session-version-unsupported", "session header version must be 3");
  if (typeof header.id !== "string" || !SESSION_ID_RE.test(header.id)) {
    throw safeError("session-id-invalid", "session header id is invalid");
  }
  if (header.cwd !== undefined && (typeof header.cwd !== "string" || !header.cwd.trim())) {
    throw safeError("session-cwd-invalid", "session header cwd is invalid");
  }
  if (cwd !== null && header.cwd !== undefined && header.cwd !== cwd) {
    throw safeError("session-cwd-mismatch", "session header cwd does not match the fresh dispatch cwd");
  }
  const sessionId = header.id;

  // Installed Pi 1.12.0 emits this exact one-shot sequence for a fresh
  // session with no tools: agent_start, turn_start, the initial system patch
  // and user prompt message pairs, one streamed assistant message, turn_end,
  // agent_end (with willRetry), and finally agent_settled (with aborted).
  const expect = (condition, code, message) => {
    if (!condition) throw safeError(code, message);
  };
  let phase = "start";
  let assistantEnd = null;

  for (let i = 1; i < records.length; i++) {
    const record = records[i];
    if (phase === "settled") throw safeError("pi-event-after-settled", "records may not follow agent_settled");
    const type = record.type;
    if (type === "session") throw safeError("session-header-duplicate", "duplicate session header");
    if (
      type === "auto_retry_start" ||
      type === "auto_retry_end" ||
      type === "summarization_retry_scheduled" ||
      type === "summarization_retry_attempt_start" ||
      type === "summarization_retry_finished" ||
      type === "compaction_start" ||
      type === "compaction_end"
    ) {
      throw safeError("pi-retry-or-compaction", "pi attempted a retry or compaction");
    }
    if (type === "tool_execution_start" || type === "tool_execution_update" || type === "tool_execution_end") {
      throw safeError("pi-tool-activity", "tool execution is not allowed");
    }

    if (phase === "start") {
      expect(type === "agent_start", "pi-event-order", "first event must be agent_start");
      phase = "agent";
      continue;
    }
    if (phase === "agent") {
      expect(type === "turn_start", "pi-extra-call", "agent must start exactly one turn");
      phase = "turn";
      continue;
    }
    if (phase === "turn") {
      if (type !== "message_start") throw safeError("pi-event-order", "expected initial system message");
      const message = record.message;
      expect(isRecord(message) && message.role === "system", "pi-message-role-unsupported", "initial message must be system");
      phase = "system_started";
      continue;
    }
    if (phase === "system_started") {
      if (type !== "message_end") throw safeError("pi-event-order", "expected initial system message_end");
      const message = record.message;
      expect(isRecord(message) && message.role === "system", "pi-message-role-unsupported", "initial message must be system");
      expect(typeof message.content === "string", "pi-message-invalid", "system message content is invalid");
      if (message.toolsAdded !== undefined) {
        expect(Array.isArray(message.toolsAdded) && message.toolsAdded.length === 0, "pi-tool-activity", "system message declared tools");
      }
      if (message.toolsRemoved !== undefined) {
        expect(Array.isArray(message.toolsRemoved) && message.toolsRemoved.length === 0, "pi-tool-activity", "system message removed tools");
      }
      phase = "system_end";
      continue;
    }
    if (phase === "system_end") {
      if (type !== "message_start") throw safeError("pi-event-order", "expected user message_start");
      const message = record.message;
      expect(isRecord(message) && message.role === "user", "pi-message-role-unsupported", "expected one initial user message");
      phase = "user_started";
      continue;
    }
    if (phase === "user_started") {
      if (type !== "message_end") throw safeError("pi-event-order", "expected user message_end");
      const message = record.message;
      expect(isRecord(message) && message.role === "user", "pi-message-role-unsupported", "expected one initial user message");
      phase = "user_end";
      continue;
    }
    if (phase === "user_end") {
      if (type !== "message_start") throw safeError("pi-event-order", "expected assistant message_start");
      const message = record.message;
      expect(isRecord(message) && message.role === "assistant", "pi-message-role-unsupported", "expected one assistant message");
      phase = "assistant_started";
      continue;
    }
    if (phase === "assistant_started") {
      if (type === "message_update") {
        expect(isRecord(record.assistantMessageEvent), "pi-message-invalid", "message_update event is invalid");
        continue;
      }
      if (type !== "message_end") throw safeError("pi-event-order", "expected assistant message_end");
      const message = record.message;
      expect(isRecord(message) && message.role === "assistant", "pi-message-role-unsupported", "expected one assistant message");
      expect(message.stopReason !== "pending", "assistant-not-complete", "pending assistant message ended");
      assistantEnd = message;
      phase = "assistant_end";
      continue;
    }
    if (phase === "assistant_end") {
      if (type !== "turn_end") throw safeError("pi-extra-call", "expected exactly one turn_end");
      if (record.toolResults !== undefined) {
        expect(Array.isArray(record.toolResults) && record.toolResults.length === 0, "pi-tool-activity", "turn_end contained tool results");
      }
      phase = "turn_end";
      continue;
    }
    if (phase === "turn_end") {
      if (type !== "agent_end") throw safeError("pi-extra-call", "expected exactly one agent_end");
      expect(record.willRetry === false, "pi-retry-not-disabled", "agent_end indicated retry or unknown retry state");
      phase = "agent_end";
      continue;
    }
    if (phase === "agent_end") {
      if (type !== "agent_settled") throw safeError("pi-event-order", "expected agent_settled after agent_end");
      expect(record.aborted === false, "pi-aborted", "agent_settled aborted or unknown");
      phase = "settled";
      continue;
    }
    throw safeError("pi-event-unsupported", "unsupported pi event");
  }

  if (phase !== "settled") throw safeError("pi-not-settled", "stream did not complete the expected event sequence");
  if (assistantEnd === null) throw safeError("assistant-missing", "no final assistant message_end record");

  const { text: finalText, tokens } = validateAssistantMessage(assistantEnd);
  const decision = parseVerdict(finalText, request);
  return { sessionId, tokens, decision };
}

export function createGrokDispatch({ reserve, settle } = {}) {
  if (typeof reserve !== "function") throw safeError("invalid-hooks", "createGrokDispatch requires a reserve function");
  if (typeof settle !== "function") throw safeError("invalid-hooks", "createGrokDispatch requires a settle function");

  return async function dispatch(rawRequest) {
    const request = validateRequest(rawRequest);

    const reservation = await reserve({ ...request });
    if (typeof reservation !== "string" || reservation.trim().length === 0) {
      throw safeError("invalid-reservation", "reserve must return a nonempty reservation string");
    }

    let root = null;
    let profileDir = null;
    let sessionId = null;
    let parsedTokens = null;
    let settled = false;
    let runResult = null;

    const safeSettle = async ({ ok, tokens, sessionIdValue }) => {
      settled = true;
      const confirmed = await settle({
        reservation,
        tokens,
        sessionId: sessionIdValue,
        model: request.model,
        role: request.role,
        ok,
      });
      return confirmed === true;
    };

    try {
      root = fs.mkdtempSync(path.join(os.tmpdir(), "grok-dispatch-"));
      fs.chmodSync(root, 0o700);
      const cwd = path.join(root, "cwd");
      const home = path.join(root, "home");
      const tmp = path.join(root, "tmp");
      profileDir = path.join(root, "profile");
      fs.mkdirSync(cwd, { mode: 0o700 });
      fs.mkdirSync(home, { mode: 0o700 });
      fs.mkdirSync(tmp, { mode: 0o700 });
      fs.mkdirSync(profileDir, { mode: 0o700 });
      seedChildSettings(profileDir);
      seedProviderAuth(profileDir);

      const args = buildPiArgs();
      const env = buildChildEnv({ home, tmp, profileDir });
      const prompt = buildPrompt(request);
      runResult = await runPiChild({ args, cwd, env, prompt });

      if (runResult.spawnError) {
        const code = runResult.spawnError.code;
        if (code === "pi-timeout") throw safeError("pi-timeout", "pi dispatch exceeded the time limit");
        if (code === "pi-output-limit") throw safeError("pi-output-limit", "pi output exceeded the transport bound");
        throw safeError("pi-spawn-error", "pi failed to start or its stdio failed");
      }
      sessionId = extractSessionIdBestEffort(runResult.stdout);
      if (runResult.signal) {
        throw safeError("pi-signal", "pi terminated by signal");
      }
      if (runResult.code !== 0) {
        throw safeError("pi-exit-nonzero", `pi exited with code ${String(runResult.code)}`);
      }

      const parsed = parsePiReviewStream(runResult.stdout, { request, cwd });
      sessionId = parsed.sessionId;
      parsedTokens = parsed.tokens;
      const confirmed = await safeSettle({ ok: true, tokens: parsed.tokens, sessionIdValue: parsed.sessionId });
      if (!confirmed) throw safeError("settlement-refused", "settle did not confirm the dispatch");

      return {
        role: request.role,
        model: request.model,
        nonce: request.nonce,
        resultSha256: request.resultSha256,
        workspaceDigest: request.workspaceDigest,
        sessionId: parsed.sessionId,
        decision: parsed.decision,
        tokens: parsed.tokens,
      };
    } catch (error) {
      if (runResult && sessionId === null) sessionId = extractSessionIdBestEffort(runResult.stdout);
      if (!settled) {
        try {
          await safeSettle({ ok: false, tokens: null, sessionIdValue: sessionId });
        } catch {
          // Settlement failure is still fail-closed; preserve the dispatch error.
        }
      }
      throw error;
    } finally {
      if (root) {
        try {
          fs.rmSync(root, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of the isolated temporary directory.
        }
      }
    }
  };
}
