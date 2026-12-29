import { redactAuditEvents } from "./redact.mjs";

function flatten(value, prefix, out) {
  if (value && typeof value === "object") {
    if (Array.isArray(value)) {
      value.forEach((entry, index) => flatten(entry, `${prefix}[${index}]`, out));
    } else {
      for (const [key, nested] of Object.entries(value)) {
        flatten(nested, prefix ? `${prefix}.${key}` : key, out);
      }
    }
    return;
  }
  out.push(`${prefix}=${String(value)}`);
}

export function formatAuditSummary(events) {
  if (!Array.isArray(events)) throw new TypeError("events must be an array");
  return redactAuditEvents(events)
    .map((event) => {
      const parts = [];
      flatten(event.details ?? {}, "details", parts);
      return `${event.id}\t${event.action}\tactor=${event.actor}\t${parts.join(" ")}`;
    })
    .join("\n");
}
