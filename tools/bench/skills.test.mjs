import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { scanAgentDir, scanSession, skillsInToolCall } from "./skills.mjs";

test("skillsInToolCall detects standard read/edit/write path", () => {
  assert.deepEqual(
    skillsInToolCall({ name: "read", arguments: { path: "/home/example/.pi/skills/tdd/SKILL.md" } }),
    ["tdd"],
  );
  assert.deepEqual(
    skillsInToolCall({ name: "read", arguments: { path: "skills/blast-radius/references/checklist.md" } }),
    ["blast-radius"],
  );
});

test("skillsInToolCall detects bash command mentioning skills/<name>/SKILL.md", () => {
  assert.deepEqual(
    skillsInToolCall({ name: "bash", arguments: { command: "cat skills/diagnosing-bugs/SKILL.md" } }),
    ["diagnosing-bugs"],
  );
});

test("skillsInToolCall detects codemode arguments.code with single and multiple skills", () => {
  assert.deepEqual(
    skillsInToolCall({
      name: "codemode",
      arguments: {
        code: `const body = await tools.read({ path: "/repo/skills/architect/SKILL.md" });`,
      },
    }),
    ["architect"],
  );

  assert.deepEqual(
    skillsInToolCall({
      name: "codemode",
      arguments: {
        code: `
          const a = await tools.read({ path: "skills/in-your-own-words/SKILL.md" });
          const b = await tools.read({ path: "/abs/skills/tdd/SKILL.md" });
          const c = await tools.read({ path: "/abs/skills/prove-it-works/references/gate.md" });
        `,
      },
    }),
    ["in-your-own-words", "tdd", "prove-it-works"],
  );
});

test("skillsInToolCall deduplicates repeated mentions within one call", () => {
  assert.deepEqual(
    skillsInToolCall({
      name: "codemode",
      arguments: {
        code: `
          await tools.read({ path: "skills/tdd/SKILL.md" });
          await tools.read({ path: "/repo/skills/tdd/SKILL.md" });
          await tools.read({ path: "/repo/skills/tdd/references/seams.md" });
        `,
      },
    }),
    ["tdd"],
  );
});

test("skillsInToolCall ignores non-load mentions like git diff or comments", () => {
  assert.deepEqual(
    skillsInToolCall({ name: "bash", arguments: { command: "git diff --stat -- skills/architect/" } }),
    [],
  );
  assert.deepEqual(
    skillsInToolCall({
      name: "codemode",
      arguments: {
        code: `
          // see skills/grilling/
          await tools.bash({ command: "git diff --stat -- skills/architect/" });
        `,
      },
    }),
    [],
  );
});

test("scanSession counts JSONL lines and deduplicates toolResult details.calls per call/turn", () => {
  const lines = [
    JSON.stringify({ type: "session", timestamp: "2026-12-10T00:00:00Z" }),
    JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call_1",
            name: "codemode",
            arguments: { code: 'await tools.read({ path: "skills/tdd/SKILL.md" });' },
          },
        ],
      },
    }),
    JSON.stringify({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "codemode",
        details: {
          calls: [
            { id: "nested_1", name: "read", args: JSON.stringify({ path: "/repo/skills/tdd/SKILL.md" }) },
            { id: "nested_2", name: "bash", args: JSON.stringify({ command: "git diff --stat -- skills/architect/" }) },
            { id: "nested_3", name: "read", args: '{"path":"/repo/skills/blast-radius/SKILL.md","extra":"truncat' },
            { id: "nested_4", name: "read", args: '{"path":"/repo/skills/interrogate/references/checklist.md","extra":"truncat' },
          ],
        },
      },
    }),
    JSON.stringify({ type: "turn_end" }),
    JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "call_2", name: "read", arguments: { path: "/repo/skills/tdd/SKILL.md" } },
        ],
      },
    }),
  ].join("\n");

  const result = scanSession(lines);
  assert.equal(result.loads, 4);
  assert.equal(result.perSkill.get("tdd"), 2);
  assert.equal(result.perSkill.get("blast-radius"), 1);
  assert.equal(result.perSkill.get("interrogate"), 1);
  assert.equal(result.perSkill.get("architect"), undefined);
  assert.deepEqual(
    { ...result.skillLoads },
    { tdd: 2, "blast-radius": 1, interrogate: 1 },
  );
});

test("skillsInToolCall enforces leading boundary on SKILL_IN_COMMAND", () => {
  assert.deepEqual(
    skillsInToolCall({ name: "bash", arguments: { command: "cat myskills/tdd/SKILL.md" } }),
    [],
  );
  assert.deepEqual(
    skillsInToolCall({ name: "bash", arguments: { command: "cat '/repo/skills/tdd/SKILL.md'" } }),
    ["tdd"],
  );
});

test("scanSession extracts details.nestedCalls and message.nestedCalls", () => {
  const result = scanSession([
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "call_details",
        details: {
          nestedCalls: [{ arguments: { path: "/repo/skills/architect/SKILL.md" } }],
        },
      },
    },
    { type: "turn_end" },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "call_msg",
        nestedCalls: [{ arguments: { path: "/repo/skills/grilling/SKILL.md" } }],
      },
    },
  ]);

  assert.equal(result.loads, 2);
  assert.deepEqual({ ...result.skillLoads }, { architect: 1, grilling: 1 });
});

test("scanSession deduplicates duplicate message and message_end with same toolCall id", () => {
  const assistantMessage = {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "call_dup",
        name: "read",
        arguments: { path: "/repo/skills/tdd/SKILL.md" },
      },
    ],
  };

  const result = scanSession([
    { type: "message", message: assistantMessage },
    { type: "message_end", message: assistantMessage },
  ]);

  assert.equal(result.loads, 1);
  assert.equal(result.perSkill.get("tdd"), 1);
});

test("scanSession ignores errored outer toolResult and errored nested calls", () => {
  const result = scanSession([
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "call_err_outer",
        isError: true,
        details: {
          calls: [{ arguments: { path: "/repo/skills/tdd/SKILL.md" } }],
        },
      },
    },
    { type: "turn_end" },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "call_err_nested",
        details: {
          nestedCalls: [
            { isError: true, arguments: { path: "/repo/skills/architect/SKILL.md" } },
            { status: "error", arguments: { path: "/repo/skills/grilling/SKILL.md" } },
            { status: "unfinished", arguments: { path: "/repo/skills/tdd/SKILL.md" } },
            { ok: false, arguments: { path: "/repo/skills/interrogate/SKILL.md" } },
            { arguments: { path: "/repo/skills/blast-radius/SKILL.md" } },
          ],
        },
      },
    },
  ]);

  assert.equal(result.loads, 1);
  assert.deepEqual({ ...result.skillLoads }, { "blast-radius": 1 });
});

test("scanSession truncated bash args only match SKILL.md, not references/", () => {
  const result = scanSession([
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "call_trunc_bash",
        details: {
          calls: [
            {
              id: "nested_bash_ref",
              name: "bash",
              args: '{"command":"cat skills/interrogate/references/checklist.md","extra":"truncat',
            },
            {
              id: "nested_bash_skill",
              name: "bash",
              args: '{"command":"cat skills/tdd/SKILL.md","extra":"truncat',
            },
          ],
        },
      },
    },
  ]);

  assert.equal(result.loads, 1);
  assert.deepEqual({ ...result.skillLoads }, { tdd: 1 });
});

test("scanAgentDir skips unreadable .jsonl files without throwing", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("root bypasses chmod 000");
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-skills-test-"));
  const sessionsDir = path.join(tmpDir, "sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });
  const unreadable = path.join(sessionsDir, "unreadable.jsonl");
  const valid = path.join(sessionsDir, "valid.jsonl");

  try {
    fs.writeFileSync(unreadable, '{"type":"session","timestamp":"2026-12-10T00:00:00Z"}\n');
    fs.chmodSync(unreadable, 0o000);
    fs.writeFileSync(
      valid,
      [
        JSON.stringify({ type: "session", timestamp: "2026-12-10T00:00:00Z" }),
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            content: [
              { type: "toolCall", id: "c1", name: "read", arguments: { path: "/repo/skills/tdd/SKILL.md" } },
            ],
          },
        }),
      ].join("\n"),
    );

    const result = scanAgentDir(tmpDir);
    assert.equal(result.sessions, 1);
    assert.equal(result.loads, 1);
    assert.deepEqual(result.skills, [{ skill: "tdd", loads: 1, sessions: 1 }]);
  } finally {
    try {
      fs.chmodSync(unreadable, 0o644);
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("scanSession recovers omitted nestedCalls argumentsBytes from details.calls preview", () => {
  const records = [
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "codemode",
        isError: false,
        nestedCalls: {
          calls: [
            { id: "c/1", name: "read", argumentsBytes: 42, status: "ok" },
            { id: "c/2", name: "read", argumentsBytes: 42, status: "error" },
          ],
        },
        details: {
          calls: [
            { id: "c/1", name: "read", args: '{"path":"skills/tdd/SKILL.md"}', status: "ok" },
            { id: "c/2", name: "read", args: '{"path":"skills/retro/SKILL.md"}', status: "error" },
          ],
        },
      },
    },
  ];
  const { skillLoads } = scanSession(records);
  assert.deepEqual({ ...skillLoads }, { tdd: 1 });
});
