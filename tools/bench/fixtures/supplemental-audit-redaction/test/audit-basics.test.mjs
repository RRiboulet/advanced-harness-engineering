import test from "node:test";
import assert from "node:assert/strict";
import { createAuditStore, serializeAuditLog } from "../src/security/audit-log.mjs";
import { formatAuditSummary } from "../src/security/summary.mjs";
import { buildAuditExport } from "../src/security/export.mjs";

const safeEvent = {
  id: "evt-100",
  timestamp: "2026-01-01T00:00:00.000Z",
  action: "user.login",
  actor: "user-1",
  details: { region: "eu", attempts: 2, nested: { ok: true } },
};

test("audit store records events in order and validates required fields", () => {
  const store = createAuditStore();
  assert.equal(store.count(), 0);
  assert.equal(store.record(safeEvent), 1);
  assert.equal(store.record({ ...safeEvent, id: "evt-101", action: "user.logout" }), 2);
  assert.deepEqual(store.list().map((event) => event.id), ["evt-100", "evt-101"]);
  assert.throws(() => store.record({ ...safeEvent, id: "" }), TypeError);
  assert.throws(() => store.record({ ...safeEvent, action: "" }), TypeError);
});

test("serializeAuditLog emits parseable JSON lines in order", () => {
  const text = serializeAuditLog([safeEvent, { ...safeEvent, id: "evt-101", action: "user.logout" }]);
  const lines = text.split("\n");
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).id, "evt-100");
  assert.equal(JSON.parse(lines[1]).action, "user.logout");
});

test("summary and export retain benign metadata", () => {
  const summary = formatAuditSummary([safeEvent]);
  assert.match(summary, /evt-100/);
  assert.match(summary, /user\.login/);
  assert.match(summary, /actor=user-1/);
  assert.match(summary, /details\.region=eu/);
  const exported = buildAuditExport([safeEvent]);
  assert.equal(exported.schemaVersion, 1);
  assert.equal(exported.eventCount, 1);
  assert.deepEqual(exported.events[0], safeEvent);
});
