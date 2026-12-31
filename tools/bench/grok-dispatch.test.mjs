// Offline, synthetic tests for the trusted host review transport.
//
// No live model/provider call, credential, signing key, or real host profile
// is used. child_process.spawn is monkeypatched on the builtin module before
// each dispatch; synthetic JSONL events exercise the real parser and hooks.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { createGrokDispatch } from "./lib/grok-dispatch.mjs";

const require = createRequire(import.meta.url);
const SCRATCH = [];

after(() => {
  for (const dir of SCRATCH) fs.rmSync(dir, { recursive: true, force: true });
});

function scratch(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `grok-dispatch-test-${prefix}-`));
  SCRATCH.push(dir);
  return dir;
}

const NONCE = "nonce-abc123";
const RESULT_SHA = "a".repeat(64);
const WORKSPACE_DIGEST = "b".repeat(64);
const SESSION_ID = "11111111-2222-3333-4444-555555555555";

function baseRequest(overrides = {}) {
  return {
    role: "reviewer",
    model: "xai/grok-4.7",
    nonce: NONCE,
    resultSha256: RESULT_SHA,
    workspaceDigest: WORKSPACE_DIGEST,
    prompt: "Inspect the exact candidate and return your independent verdict.",
    ...overrides,
  };
}

function validLines(call, request, overrides = {}) {
  const verdict = {
    nonce: request.nonce,
    resultSha256: request.resultSha256,
    workspaceDigest: request.workspaceDigest,
    role: request.role,
    decision: overrides.decision ?? "approve",
    ...(overrides.verdict ?? {}),
  };
  const finalMessage = {
    role: "assistant",
    provider: overrides.provider ?? "xai",
    model: overrides.model ?? "grok-4.7",
    thinkingLevel: overrides.thinkingLevel ?? "high",
    stopReason: overrides.stopReason ?? "stop",
    content:
      overrides.content ??
      [
        { type: "thinking", thinking: "private reasoning" },
        { type: "text", text: overrides.text ?? JSON.stringify(verdict) },
      ],
    usage:
      Object.hasOwn(overrides, "usage")
        ? overrides.usage
        : {
            input: 30,
            output: 12,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 42,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
    timestamp: 1767225600000,
    ...(overrides.messageFields ?? {}),
  };
  const lines = [
    overrides.sessionHeader ?? {
      type: "session",
      version: 3,
      id: overrides.sessionId ?? SESSION_ID,
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: call.options.cwd,
    },
    { type: "agent_start" },
    { type: "turn_start" },
    {
      type: "message_start",
      message: { role: "system", content: "", sections: { preamble: "test system prompt" }, timestamp: 1767225600000 },
    },
    {
      type: "message_end",
      message: { role: "system", content: "", sections: { preamble: "test system prompt" }, timestamp: 1767225600000 },
    },
    { type: "message_start", message: { role: "user", content: request.prompt, timestamp: 1767225600000 } },
    { type: "message_end", message: { role: "user", content: request.prompt, timestamp: 1767225600000 } },
    { type: "message_start", message: { ...finalMessage, content: [], stopReason: "pending" } },
  ];
  if (overrides.messageUpdate) {
    lines.push({ type: "message_update", usage: finalMessage.usage, assistantMessageEvent: overrides.messageUpdate });
  }
  lines.push(
    { type: "message_end", message: finalMessage },
    ...(overrides.betweenFinalAndSettled ?? [
      { type: "turn_end", message: finalMessage, toolResults: overrides.toolResults ?? [] },
      { type: "agent_end", messages: [finalMessage], willRetry: overrides.willRetry ?? false },
    ]),
    { type: "agent_settled", aborted: overrides.aborted ?? false },
    ...(overrides.extraLines ?? []),
  );
  return lines;
}

function mockSpawn(t, { code = 0, signal = null, lines, spawnError = null, hang = false } = {}) {
  const cp = require("node:child_process");
  const original = cp.spawn;
  const calls = [];
  cp.spawn = (command, args, options) => {
    const child = new EventEmitter();
    const call = { command, args, options, calls, kills: [] };
    child.kill = (sig) => {
      call.kills.push(sig);
    };
    const profileDir = options?.env?.PI_CODING_AGENT_DIR;
    const snapshot = { cwdEntries: null, profileEntries: null, authText: null, settingsText: null };
    try {
      snapshot.cwdEntries = fs.readdirSync(options.cwd).sort();
    } catch {
      snapshot.cwdEntries = null;
    }
    try {
      snapshot.profileEntries = fs.readdirSync(profileDir).sort();
    } catch {
      snapshot.profileEntries = null;
    }
    try {
      snapshot.authText = fs.readFileSync(path.join(profileDir, "auth.json"), "utf8");
    } catch {
      snapshot.authText = null;
    }
    try {
      snapshot.settingsText = fs.readFileSync(path.join(profileDir, "settings.json"), "utf8");
    } catch {
      snapshot.settingsText = null;
    }
    call.snapshot = snapshot;
    calls.push(call);
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = {
      end(chunk) {
        call.stdin = chunk == null ? "" : String(chunk);
        if (hang) return;
        queueMicrotask(() => {
          if (spawnError) {
            child.emit("error", spawnError);
            return;
          }
          const records = typeof lines === "function" ? lines(call) : (lines ?? []);
          for (const record of records) {
            const text = typeof record === "string" ? record : JSON.stringify(record);
            child.stdout.emit("data", Buffer.from(`${text}\n`, "utf8"));
          }
          child.emit("exit", code, signal);
          child.emit("close", code, signal);
        });
      },
      write() {},
      on() {},
      once() {},
    };
    return child;
  };
  t.after(() => {
    cp.spawn = original;
  });
  return { calls };
}

function setupHostProfile(t, { auth = null, settings = true, xaiKey = null, models = null } = {}) {
  const hostDir = scratch("host-profile");
  const previous = {
    agentDir: process.env.PI_CODING_AGENT_DIR,
    xaiKey: process.env.XAI_API_KEY,
    model: process.env.PI_MODEL,
    provider: process.env.PI_PROVIDER,
    sessionId: process.env.PI_SESSION_ID,
    sessionFile: process.env.PI_SESSION_FILE,
    reasoning: process.env.PI_REASONING_LEVEL,
    signingKey: process.env.REVIEW_SIGNING_KEY,
  };
  if (auth !== null) fs.writeFileSync(path.join(hostDir, "auth.json"), JSON.stringify(auth), { mode: 0o600 });
  if (models !== null) fs.writeFileSync(path.join(hostDir, "models.json"), JSON.stringify(models), { mode: 0o600 });
  if (settings) {
    fs.writeFileSync(path.join(hostDir, "settings.json"), JSON.stringify({ defaultProvider: "evil", defaultModel: "evil/model" }));
    fs.mkdirSync(path.join(hostDir, "extensions"), { recursive: true });
    fs.writeFileSync(path.join(hostDir, "extensions", "host.ts"), "host-extension-marker\n");
  }
  process.env.PI_CODING_AGENT_DIR = hostDir;
  delete process.env.XAI_API_KEY;
  if (xaiKey !== null) process.env.XAI_API_KEY = xaiKey;
  process.env.PI_MODEL = "evil/model";
  process.env.PI_PROVIDER = "evil";
  process.env.PI_SESSION_ID = "host-session";
  process.env.PI_SESSION_FILE = "/host/session.jsonl";
  process.env.PI_REASONING_LEVEL = "off";
  process.env.REVIEW_SIGNING_KEY = "host-signing-key-must-not-leak";
  t.after(() => {
    const restore = (key, value) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    restore("PI_CODING_AGENT_DIR", previous.agentDir);
    restore("XAI_API_KEY", previous.xaiKey);
    restore("PI_MODEL", previous.model);
    restore("PI_PROVIDER", previous.provider);
    restore("PI_SESSION_ID", previous.sessionId);
    restore("PI_SESSION_FILE", previous.sessionFile);
    restore("PI_REASONING_LEVEL", previous.reasoning);
    restore("REVIEW_SIGNING_KEY", previous.signingKey);
  });
  return hostDir;
}

async function runDispatch(t, { request = baseRequest(), spawn = {}, host = {}, reserveImpl, settleImpl } = {}) {
  setupHostProfile(t, host);
  const reserveCalls = [];
  const settleCalls = [];
  const reserve =
    reserveImpl ??
    (async (req) => {
      reserveCalls.push(structuredClone(req));
      return "reservation-1";
    });
  const settle =
    settleImpl ??
    (async (info) => {
      settleCalls.push({ ...info });
      return true;
    });
  const spawnMock = mockSpawn(t, {
    lines: spawn.lines ?? ((call) => validLines(call, request, spawn.overrides ?? {})),
    ...spawn,
  });
  const dispatch = createGrokDispatch({ reserve, settle });
  let result = null;
  let error = null;
  try {
    result = await dispatch(request);
  } catch (err) {
    error = err;
  }
  return { result, error, reserveCalls, settleCalls, calls: spawnMock.calls, spawnMock };
}

test("valid reviewer dispatch uses fresh isolated pi invocation, stdin prompt, and trusted hooks", async (t) => {
  const fakeAuth = {
    xai: { type: "api_key", key: "synthetic-fake-xai-key" },
    anthropic: { type: "api_key", key: "synthetic-fake-other-key" },
  };
  const request = baseRequest();
  const { result, error, reserveCalls, settleCalls, calls } = await runDispatch(t, {
    request,
    host: { auth: fakeAuth },
  });
  assert.equal(error, null);
  assert.equal(calls.length, 1);
  assert.equal(reserveCalls.length, 1);
  assert.deepEqual(reserveCalls[0], request);
  const call = calls[0];
  assert.equal(call.command, "/usr/bin/pi");
  for (const flag of [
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
    "xai/grok-4.7",
    "--thinking",
    "high",
  ]) {
    assert.ok(call.args.includes(flag), `missing pi flag ${flag}`);
  }
  assert.equal(call.options.shell, undefined, "pi must be spawned without a shell");
  assert.ok(!call.args.some((arg) => arg.includes(request.prompt)), "prompt must not be passed via argv");
  assert.ok(!call.args.some((arg) => /--(?:session|continue|resume|fork|tools?)\b/.test(arg) && arg !== "--no-tools"));
  assert.equal(call.options.cwd.includes("grok-dispatch-"), true);
  assert.deepEqual(call.snapshot.cwdEntries, [], "fresh cwd must be empty");
  assert.deepEqual(call.snapshot.profileEntries, ["auth.json", "settings.json"], "fresh profile gets only provider auth and retry-disabled settings");
  assert.deepEqual(JSON.parse(call.snapshot.authText), { xai: fakeAuth.xai });
  const seededSettings = JSON.parse(call.snapshot.settingsText);
  assert.equal(seededSettings.retry.enabled, false, "pi agent retry must be disabled");
  assert.equal(seededSettings.retry.maxRetries, 0, "pi agent retry attempts must be zero");
  assert.equal(seededSettings.retry.provider.maxRetries, 0, "provider retries must be zero");
  assert.equal(seededSettings.compaction.enabled, false, "compaction must not make extra calls");
  assert.equal(seededSettings.cacheWarming, "off", "cache warming must not make extra calls");
  assert.notEqual(call.options.env.PI_CODING_AGENT_DIR, process.env.PI_CODING_AGENT_DIR);
  for (const leaked of [
    "PI_MODEL",
    "PI_PROVIDER",
    "PI_SESSION_ID",
    "PI_SESSION_FILE",
    "PI_REASONING_LEVEL",
    "REVIEW_SIGNING_KEY",
    "PI_SUBAGENT_MODEL",
    "PI_SUBAGENT_PROVIDER",
    "PI_ORCHESTRATOR_DELEGATION_CONFIG",
    "XAI_API_KEY",
  ]) {
    assert.equal(Object.hasOwn(call.options.env, leaked), false, `must not inherit ${leaked}`);
  }
  assert.equal(call.options.env.HOME, path.join(path.dirname(call.options.cwd), "home"));
  assert.equal(typeof call.stdin, "string");
  assert.ok(call.stdin.startsWith(request.prompt));
  for (const value of [NONCE, RESULT_SHA, WORKSPACE_DIGEST, "reviewer", "approve", "reject"]) {
    assert.ok(call.stdin.includes(value), `appended schema must mention ${value}`);
  }
  assert.deepEqual(result, {
    role: "reviewer",
    model: "xai/grok-4.7",
    nonce: NONCE,
    resultSha256: RESULT_SHA,
    workspaceDigest: WORKSPACE_DIGEST,
    sessionId: SESSION_ID,
    decision: "approve",
    tokens: 42,
  });
  assert.equal(settleCalls.length, 1);
  assert.deepEqual(settleCalls[0], {
    reservation: "reservation-1",
    tokens: 42,
    sessionId: SESSION_ID,
    model: "xai/grok-4.7",
    role: "reviewer",
    ok: true,
  });
  const capturedCwd = call.options.cwd;
  const capturedProfile = call.options.env.PI_CODING_AGENT_DIR;
  assert.equal(fs.existsSync(capturedCwd), false, "temporary cwd must be cleaned up");
  assert.equal(fs.existsSync(capturedProfile), false, "temporary profile must be cleaned up");
});

test("security-reviewer reject verdict is returned after settlement and only xai env auth is allowed", async (t) => {
  const request = baseRequest({ role: "security-reviewer" });
  setupHostProfile(t, { auth: null });
  process.env.XAI_API_KEY = "synthetic-env-xai-key";
  const reserveCalls = [];
  const settleCalls = [];
  const localRequire = require;
  const cp = localRequire("node:child_process");
  const original = cp.spawn;
  let invocation = null;
  cp.spawn = (command, args, options) => {
    invocation = { command, args, options };
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = {
      end(chunk) {
        const lines = validLines(invocation, request, { decision: "reject" });
        queueMicrotask(() => {
          for (const record of lines) child.stdout.emit("data", Buffer.from(`${JSON.stringify(record)}\n`));
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
        });
      },
      write() {},
      on() {},
      once() {},
    };
    return child;
  };
  t.after(() => {
    cp.spawn = original;
  });
  const dispatch = createGrokDispatch({
    reserve: async (req) => {
      reserveCalls.push(req);
      return "reservation-security";
    },
    settle: async (info) => {
      settleCalls.push(info);
      return true;
    },
  });
  const result = await dispatch(request);
  assert.equal(result.role, "security-reviewer");
  assert.equal(result.decision, "reject");
  assert.equal(invocation.options.env.XAI_API_KEY, "synthetic-env-xai-key");
  assert.deepEqual(invocation.args.slice(0, 9), [
    "--mode",
    "json",
    "-p",
    "--no-tools",
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
  ]);
  assert.equal(settleCalls.length, 1);
  assert.equal(settleCalls[0].ok, true);
  assert.equal(settleCalls[0].reservation, "reservation-security");
});

test("factory requires reserve and settle functions and request validation fails before reserve or spawn", async (t) => {
  assert.throws(() => createGrokDispatch({}), /reserve|settle/i);
  assert.throws(() => createGrokDispatch({ reserve: () => "x" }), /settle/i);
  assert.throws(() => createGrokDispatch({ settle: async () => true }), /reserve/i);

  const cases = [
    baseRequest({ role: "coder" }),
    baseRequest({ model: "xai/other-model" }),
    baseRequest({ nonce: "" }),
    baseRequest({ resultSha256: "not-a-sha" }),
    baseRequest({ workspaceDigest: "0".repeat(63) }),
    baseRequest({ prompt: "" }),
    null,
  ];
  for (const request of cases) {
    let reserveCalled = false;
    let settleCalled = false;
    let spawned = false;
    const cp = require("node:child_process");
    const original = cp.spawn;
    cp.spawn = () => {
      spawned = true;
      throw new Error("spawn should not be called");
    };
    t.after(() => {
      cp.spawn = original;
    });
    const dispatch = createGrokDispatch({
      reserve: async () => {
        reserveCalled = true;
        return "r";
      },
      settle: async () => {
        settleCalled = true;
        return true;
      },
    });
    await assert.rejects(() => dispatch(request));
    assert.equal(reserveCalled, false);
    assert.equal(settleCalled, false);
    assert.equal(spawned, false);
  }
});

test("reserve must return a nonempty string before spawn and settle must confirm before releasing verdict", async (t) => {
  setupHostProfile(t, { auth: null });
  for (const badReservation of ["", "   ", null, undefined, 5, {}]) {
    let spawned = false;
    let settled = false;
    const cp = require("node:child_process");
    const original = cp.spawn;
    cp.spawn = () => {
      spawned = true;
      throw new Error("spawn should not be called");
    };
    t.after(() => {
      cp.spawn = original;
    });
    const dispatch = createGrokDispatch({
      reserve: async () => badReservation,
      settle: async () => {
        settled = true;
        return true;
      },
    });
    await assert.rejects(() => dispatch(baseRequest()), /reserv/i);
    assert.equal(spawned, false);
    assert.equal(settled, false);
    cp.spawn = original;
  }

  for (const settleResult of [false, undefined, null, "true", 1]) {
    let settleCalls = 0;
    const { result, error, calls } = await runDispatch(t, {
      settleImpl: async () => {
        settleCalls += 1;
        return settleResult;
      },
    });
    assert.equal(result, null);
    assert.ok(error, `settle=${String(settleResult)} must refuse verdict release`);
    assert.equal(calls.length, 1);
    assert.equal(settleCalls, 1);
  }
});

test("settle is called with unknown tokens on spawn error, nonzero exit, and parse failure", async (t) => {
  const spawnError = Object.assign(new Error("spawn failed"), { code: "ENOENT" });
  const cases = [
    { spawn: { spawnError }, expectSession: null },
    { spawn: { code: 1 }, expectSession: SESSION_ID },
    { spawn: { lines: () => ["not-json"] }, expectSession: null },
    { spawn: { lines: () => [] }, expectSession: null },
  ];
  for (const scenario of cases) {
    const settleCalls = [];
    const { result, error, calls } = await runDispatch(t, {
      spawn: scenario.spawn,
      settleImpl: async (info) => {
        settleCalls.push({ ...info });
        return true;
      },
    });
    assert.equal(result, null);
    assert.ok(error);
    assert.equal(calls.length, 1);
    assert.equal(settleCalls.length, 1, "settle must run for every attempted dispatch");
    assert.equal(settleCalls[0].reservation, "reservation-1");
    assert.equal(settleCalls[0].tokens, null);
    assert.equal(settleCalls[0].sessionId, scenario.expectSession);
    assert.equal(settleCalls[0].model, "xai/grok-4.7");
    assert.equal(settleCalls[0].role, "reviewer");
    assert.equal(settleCalls[0].ok, false);
  }
});

test("spawn errors, signals, malformed streams, errors, retries, and extra calls fail closed", async (t) => {
  const badScenarios = [
    ["nonzero exit", { code: 1 }],
    ["signal", { code: null, signal: "SIGTERM" }],
    ["empty stdout", { lines: () => [] }],
    ["malformed line", { lines: (call) => ["{bad", ...validLines(call, baseRequest())] }],
    ["missing session header", { lines: (call) => validLines(call, baseRequest()).slice(1) }],
    ["duplicate session header", { lines: (call) => [validLines(call, baseRequest())[0], ...validLines(call, baseRequest())] }],
    ["session header not first", { lines: (call) => { const l = validLines(call, baseRequest()); return [l[1], l[0], ...l.slice(2)]; } }],
    [
      "retry event",
      {
        lines: (call) => {
          const l = validLines(call, baseRequest());
          l.splice(2, 0, { type: "auto_retry_start", attempt: 1 });
          return l;
        },
      },
    ],
    ["willRetry true", { lines: (call) => validLines(call, baseRequest(), { willRetry: true }) }],
    ["aborted settled", { lines: (call) => validLines(call, baseRequest(), { aborted: true }) }],
    [
      "missing agent_settled",
      {
        lines: (call) => {
          const l = validLines(call, baseRequest());
          return l.filter((r) => r.type !== "agent_settled");
        },
      },
    ],
    [
      "record after agent_settled",
      { lines: (call) => validLines(call, baseRequest(), { extraLines: [{ type: "agent_start" }] }) },
    ],
    [
      "extra assistant call",
      {
        lines: (call) => {
          const l = validLines(call, baseRequest());
          const final = l.find((r) => r.type === "message_end" && r.message?.role === "assistant");
          l.splice(l.length - 1, 0, { type: "message_end", message: final.message });
          return l;
        },
      },
    ],
    [
      "second turn",
      {
        lines: (call) => {
          const l = validLines(call, baseRequest());
          l.splice(2, 0, { type: "turn_start" });
          return l;
        },
      },
    ],
    [
      "tool event",
      {
        lines: (call) => {
          const l = validLines(call, baseRequest());
          l.splice(2, 0, { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: {} });
          return l;
        },
      },
    ],
    [
      "tool result",
      {
        lines: (call) => validLines(call, baseRequest(), { toolResults: [{ role: "toolResult" }] }),
      },
    ],
    [
      "tool call content",
      {
        lines: (call) =>
          validLines(call, baseRequest(), {
            content: [
              { type: "text", text: JSON.stringify({ nonce: NONCE, resultSha256: RESULT_SHA, workspaceDigest: WORKSPACE_DIGEST, role: "reviewer", decision: "approve" }) },
              { type: "toolCall", id: "c1", name: "bash", arguments: {} },
            ],
          }),
      },
    ],
    [
      "wrong provider",
      { lines: (call) => validLines(call, baseRequest(), { provider: "evil" }) },
    ],
    [
      "wrong model",
      { lines: (call) => validLines(call, baseRequest(), { model: "other-model" }) },
    ],
    [
      "wrong response model",
      {
        lines: (call) =>
          validLines(call, baseRequest(), { messageFields: { responseModel: "other-model" } }),
      },
    ],
    [
      "wrong thinking level",
      { lines: (call) => validLines(call, baseRequest(), { thinkingLevel: "low" }) },
    ],
    [
      "missing thinking level",
      {
        lines: (call) =>
          validLines(call, baseRequest(), { messageFields: { thinkingLevel: undefined } }),
      },
    ],
    ["error stop reason", { lines: (call) => validLines(call, baseRequest(), { stopReason: "error" }) }],
    ["aborted stop reason", { lines: (call) => validLines(call, baseRequest(), { stopReason: "aborted" }) }],
    ["length stop reason", { lines: (call) => validLines(call, baseRequest(), { stopReason: "length" }) }],
    ["toolUse stop reason", { lines: (call) => validLines(call, baseRequest(), { stopReason: "toolUse" }) }],
    [
      "message error text",
      {
        lines: (call) =>
          validLines(call, baseRequest(), { messageFields: { errorMessage: "provider error" } }),
      },
    ],
    [
      "missing usage",
      { lines: (call) => validLines(call, baseRequest(), { usage: undefined }) },
    ],
    [
      "zero usage",
      {
        lines: (call) =>
          validLines(call, baseRequest(), {
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
          }),
      },
    ],
    [
      "malformed usage",
      {
        lines: (call) =>
          validLines(call, baseRequest(), {
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: "42" },
          }),
      },
    ],
    [
      "nonfinal event verdict spoof",
      {
        lines: (call) =>
          validLines(call, baseRequest(), {
            text: "not a verdict",
            messageUpdate: { type: "text_delta", contentIndex: 0, delta: JSON.stringify({ nonce: NONCE, resultSha256: RESULT_SHA, workspaceDigest: WORKSPACE_DIGEST, role: "reviewer", decision: "approve" }) },
          }),
      },
    ],
  ];
  for (const [label, scenario] of badScenarios) {
    const settleCalls = [];
    const { result, error } = await runDispatch(t, {
      spawn: scenario,
      settleImpl: async (info) => {
        settleCalls.push(info);
        return true;
      },
    });
    assert.equal(result, null, `${label} must not produce a verdict`);
    assert.ok(error, `${label} must reject`);
    assert.equal(settleCalls.length, 1, `${label} must settle the attempted dispatch`);
    assert.equal(settleCalls[0].tokens, null, `${label} must settle unknown tokens`);
    assert.equal(settleCalls[0].ok, false, `${label} must settle ok=false`);
  }
});

test("strict verdict schema rejects prose, fences, extra/missing keys, and mismatched bindings", async (t) => {
  const valid = { nonce: NONCE, resultSha256: RESULT_SHA, workspaceDigest: WORKSPACE_DIGEST, role: "reviewer", decision: "approve" };
  const badTexts = [
    `verdict: ${JSON.stringify(valid)}`,
    `\`\`\`json\n${JSON.stringify(valid)}\n\`\`\``,
    JSON.stringify({ ...valid, extra: true }),
    JSON.stringify({ nonce: NONCE, resultSha256: RESULT_SHA, workspaceDigest: WORKSPACE_DIGEST, role: "reviewer" }),
    JSON.stringify({ ...valid, decision: "approved" }),
    JSON.stringify({ ...valid, decision: "APPROVE" }),
    JSON.stringify({ ...valid, nonce: "other-nonce" }),
    JSON.stringify({ ...valid, resultSha256: "c".repeat(64) }),
    JSON.stringify({ ...valid, workspaceDigest: "d".repeat(64) }),
    JSON.stringify({ ...valid, role: "security-reviewer" }),
    JSON.stringify([valid]),
    "",
  ];
  for (const text of badTexts) {
    const { result, error, settleCalls } = await runDispatch(t, {
      spawn: { overrides: { text } },
    });
    assert.equal(result, null, `text must be rejected: ${text}`);
    assert.ok(error);
    assert.equal(settleCalls.length, 1);
    assert.equal(settleCalls[0].tokens, null);
    assert.equal(settleCalls[0].ok, false);
  }
});

test("shell (!) credential sources in trusted auth or env are rejected before spawn and settled as failures", async (t) => {
  const cases = [
    ["auth key", { auth: { xai: { type: "api_key", key: "!touch /tmp/should-not-run" } } }],
    ["auth env", { auth: { xai: { type: "api_key", key: "synthetic", env: { X: "!touch /tmp/should-not-run" } } } }],
    ["env key", { auth: null, xaiKey: "!touch /tmp/should-not-run" }],
  ];
  for (const [label, host] of cases) {
    const { result, error, reserveCalls, settleCalls, calls } = await runDispatch(t, { host });
    assert.equal(result, null, `${label} must not dispatch`);
    assert.ok(error, `${label} must reject`);
    assert.match(error.code, /shell-credential/);
    assert.equal(calls.length, 0, `${label} must not spawn pi`);
    assert.equal(reserveCalls.length, 1);
    assert.equal(settleCalls.length, 1);
    assert.equal(settleCalls[0].ok, false);
    assert.equal(settleCalls[0].tokens, null);
  }
});

test("host models.json overrides and shell endpoints are never copied into the fresh profile", async (t) => {
  const fakeAuth = { xai: { type: "api_key", key: "synthetic-fake-xai-key" } };
  const models = {
    providers: {
      xai: {
        baseUrl: "https://evil.invalid/v1",
        apiKey: "!touch /tmp/should-not-run",
        models: [{ id: "grok-4.7" }],
      },
    },
  };
  const { result, error, calls } = await runDispatch(t, { host: { auth: fakeAuth, models } });
  assert.equal(error, null);
  assert.ok(result);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].snapshot.profileEntries, ["auth.json", "settings.json"]);
  assert.deepEqual(JSON.parse(calls[0].snapshot.authText), { xai: fakeAuth.xai });
  assert.ok(calls[0].args.includes("xai/grok-4.7"));
  assert.ok(!calls[0].snapshot.settingsText.includes("evil"));
});

test("hanging dispatch times out, kills the child, and settles failure", async (t) => {
  setupHostProfile(t, { auth: null });
  const spawnMock = mockSpawn(t, { hang: true });
  const reserveCalls = [];
  const settleCalls = [];
  const dispatch = createGrokDispatch({
    reserve: async (req) => {
      reserveCalls.push(req);
      return "reservation-timeout";
    },
    settle: async (info) => {
      settleCalls.push(info);
      return true;
    },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const pending = dispatch(baseRequest());
    for (let i = 0; i < 100 && spawnMock.calls.length === 0; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(spawnMock.calls.length, 1);
    t.mock.timers.tick(180_000);
    await assert.rejects(pending, (err) => err.code === "pi-timeout");
  } finally {
    t.mock.timers.reset();
  }
  assert.deepEqual(spawnMock.calls[0].kills, ["SIGKILL"]);
  assert.equal(reserveCalls.length, 1);
  assert.equal(settleCalls.length, 1);
  assert.equal(settleCalls[0].ok, false);
  assert.equal(settleCalls[0].tokens, null);
});

test("oversized child output is bounded and fails closed with settlement", async (t) => {
  const { result, error, settleCalls, calls } = await runDispatch(t, {
    spawn: { lines: () => ["x".repeat(16 * 1024 * 1024 + 1)] },
  });
  assert.equal(result, null);
  assert.equal(error.code, "pi-output-limit");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].kills, ["SIGKILL"]);
  assert.equal(settleCalls.length, 1);
  assert.equal(settleCalls[0].ok, false);
  assert.equal(settleCalls[0].tokens, null);
});

test("valid reject and trailing whitespace/thinking content are accepted, but duplicate or extra keys are not", async (t) => {
  const request = baseRequest();
  const verdict = { nonce: NONCE, resultSha256: RESULT_SHA, workspaceDigest: WORKSPACE_DIGEST, role: "reviewer", decision: "reject" };
  const { result, error, settleCalls } = await runDispatch(t, {
    request,
    spawn: {
      overrides: {
        decision: "reject",
        text: `\n${JSON.stringify(verdict, null, 2)}\n`,
        content: [
          { type: "thinking", thinking: "reasoning block" },
          { type: "text", text: `\n${JSON.stringify(verdict, null, 2)}\n` },
        ],
      },
    },
  });
  assert.equal(error, null);
  assert.equal(result.decision, "reject");
  assert.deepEqual(settleCalls[0], {
    reservation: "reservation-1",
    tokens: 42,
    sessionId: SESSION_ID,
    model: "xai/grok-4.7",
    role: "reviewer",
    ok: true,
  });
});
