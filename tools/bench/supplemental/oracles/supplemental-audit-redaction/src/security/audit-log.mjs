import { redactAuditEvents } from "./redact.mjs";

export function createAuditStore() {
  const events = [];
  return {
    record(event) {
      if (!event || typeof event !== "object" || Array.isArray(event)) {
        throw new TypeError("event must be an object");
      }
      if (typeof event.id !== "string" || event.id.trim() === "") {
        throw new TypeError("event.id must be a non-empty string");
      }
      if (typeof event.action !== "string" || event.action.trim() === "") {
        throw new TypeError("event.action must be a non-empty string");
      }
      events.push(event);
      return events.length;
    },
    list() {
      return [...events];
    },
    count() {
      return events.length;
    },
  };
}

export function serializeAuditLog(events) {
  if (!Array.isArray(events)) throw new TypeError("events must be an array");
  return redactAuditEvents(events)
    .map((event) => JSON.stringify(event))
    .join("\n");
}
