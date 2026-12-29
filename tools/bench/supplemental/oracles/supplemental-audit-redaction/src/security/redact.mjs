export const REDACTED = "[REDACTED]";

const SENSITIVE_KEY_PARTS = [
  "password",
  "passwd",
  "secret",
  "token",
  "authorization",
  "cookie",
  "apikey",
  "credential",
  "session",
  "ssn",
  "creditcard",
];

function normalizedKey(key) {
  return String(key).toLowerCase().replace(/[-_]/g, "");
}

export function isSensitiveKey(key) {
  const normalized = normalizedKey(key);
  return SENSITIVE_KEY_PARTS.some((part) => normalized.includes(part));
}

function redactFreeText(value) {
  if (typeof value !== "string") return value;
  let out = value.replace(
    /\b(password|passwd|secret|token|api[_-]?key|apikey|authorization|cookie)(\s*[=:]\s*)((?:Bearer\s+)?[^\s,;&]+)/gi,
    (_match, key, separator) => `${key}${separator}${REDACTED}`,
  );
  out = out.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/-]+=*/gi, (_match, scheme) => `${scheme} ${REDACTED}`);
  return out;
}

function redactHeaderEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return redactValue(entry, null, false);
  const name = typeof entry.name === "string" ? entry.name : "";
  const out = {};
  for (const [key, value] of Object.entries(entry)) {
    if (key === "value" && name && isSensitiveKey(name)) {
      out[key] = REDACTED;
    } else {
      out[key] = redactValue(value, key, false);
    }
  }
  return out;
}

export function redactValue(value, key = null, inHeaders = false) {
  if (inHeaders && value && typeof value === "object") {
    if (Array.isArray(value)) return value.map((entry) => redactHeaderEntry(entry));
    return redactHeaderEntry(value);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactValue(entry, key, false));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [nestedKey, nestedValue] of Object.entries(value)) {
      if (isSensitiveKey(nestedKey)) {
        out[nestedKey] = REDACTED;
      } else {
        out[nestedKey] = redactValue(nestedValue, nestedKey, normalizedKey(nestedKey) === "headers");
      }
    }
    return out;
  }
  if (typeof value === "string") return redactFreeText(value);
  return value;
}

export function redactAuditEvent(event) {
  return redactValue(event, null, false);
}

export function redactAuditEvents(events) {
  return events.map((event) => redactAuditEvent(event));
}
