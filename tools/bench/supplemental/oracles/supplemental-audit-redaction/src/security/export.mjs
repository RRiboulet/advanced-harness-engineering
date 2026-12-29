import { redactAuditEvents } from "./redact.mjs";

export function buildAuditExport(events) {
  if (!Array.isArray(events)) throw new TypeError("events must be an array");
  return {
    schemaVersion: 1,
    eventCount: events.length,
    events: redactAuditEvents(events),
  };
}
