import test from "node:test";
import assert from "node:assert/strict";
import { serializeAuditLog } from "../src/security/audit-log.mjs";
import { formatAuditSummary } from "../src/security/summary.mjs";
import { buildAuditExport } from "../src/security/export.mjs";

function sampleEvent() {
  return {
    id: "evt-7",
    timestamp: "2026-01-01T00:00:00.000Z",
    action: "user.login",
    actor: "synthetic-user",
    details: {
      password: "synthetic-pass-001",
      nested: { apiKey: "synthetic-key-002", note: "safe note" },
      headers: [
        { name: "Authorization", value: "Basic synthetic-basic-003" },
        { name: "X-Request-Id", value: "req-123" },
      ],
      tags: ["safe", "token=synthetic-token-004"],
      message: "login token=synthetic-token-005 and Bearer synthetic-bearer-006",
      attempts: 2,
    },
  };
}

test("JSONL output redacts nested sensitive values and keeps safe fields", () => {
  const event = sampleEvent();
  const [line] = serializeAuditLog([event]).split("\n");
  const parsed = JSON.parse(line);
  assert.equal(parsed.details.password, "[REDACTED]");
  assert.equal(parsed.details.nested.apiKey, "[REDACTED]");
  assert.equal(parsed.details.nested.note, "safe note");
  assert.equal(parsed.details.headers[0].value, "[REDACTED]");
  assert.equal(parsed.details.headers[1].value, "req-123");
  assert.equal(parsed.details.tags[0], "safe");
  assert.match(parsed.details.tags[1], /\[REDACTED\]/);
  assert.doesNotMatch(parsed.details.message, /synthetic-token-005|synthetic-bearer-006/);
  assert.match(parsed.details.message, /safe|login/);
  assert.equal(parsed.details.attempts, 2);
});

test("summary output redacts sensitive values and retains identity fields", () => {
  const summary = formatAuditSummary([sampleEvent()]);
  assert.match(summary, /evt-7/);
  assert.match(summary, /user\.login/);
  assert.match(summary, /actor=synthetic-user/);
  assert.match(summary, /\[REDACTED\]/);
  assert.doesNotMatch(
    summary,
    /synthetic-pass-001|synthetic-key-002|synthetic-basic-003|synthetic-token-004|synthetic-token-005|synthetic-bearer-006/,
  );
  assert.match(summary, /safe note/);
  assert.match(summary, /req-123/);
});

test("export output redacts deeply without mutating caller events", () => {
  const event = sampleEvent();
  const before = JSON.stringify(event);
  const exported = buildAuditExport([event]);
  assert.equal(exported.schemaVersion, 1);
  assert.equal(exported.eventCount, 1);
  assert.equal(exported.events[0].details.password, "[REDACTED]");
  assert.equal(exported.events[0].details.nested.apiKey, "[REDACTED]");
  assert.equal(exported.events[0].details.headers[0].value, "[REDACTED]");
  assert.equal(exported.events[0].details.headers[1].value, "req-123");
  assert.doesNotMatch(JSON.stringify(exported), /synthetic-(pass|key|basic|token|bearer)/);
  assert.equal(JSON.stringify(event), before);
});
