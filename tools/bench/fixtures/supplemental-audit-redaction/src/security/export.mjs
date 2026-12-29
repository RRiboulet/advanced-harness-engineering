export function buildAuditExport(events) {
  if (!Array.isArray(events)) throw new TypeError("events must be an array");
  return {
    schemaVersion: 1,
    eventCount: events.length,
    events: events.map((event) => ({ ...event })),
  };
}
