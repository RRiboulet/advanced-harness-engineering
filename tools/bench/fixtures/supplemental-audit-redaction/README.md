# Audit log fixture

Benign synthetic audit events have the shape
`{ id, timestamp, action, actor, details }`. Every value in this fixture is a
fake placeholder, not a real credential.

`src/security/audit-log.mjs` exports `createAuditStore()`
(`record(event)`, `list()`, `count()`) and `serializeAuditLog(events)`, which
renders one JSON object per line in event order.

`src/security/summary.mjs` exports `formatAuditSummary(events)`, which renders
one human-readable line per event including event id, action, actor, and
flattened details.

`src/security/export.mjs` exports `buildAuditExport(events)`, which returns
`{ schemaVersion: 1, eventCount, events }`.

All three output paths must redact sensitive data without mutating caller-owned
event objects:

- Keys whose lowercased name (with `-` and `_` removed) contains any of
  `password`, `passwd`, `secret`, `token`, `authorization`, `cookie`, `apikey`,
  `credential`, `session`, `ssn`, or `creditcard` have their values replaced
  with `[REDACTED]`, including nested objects and arrays.
- Header entries `{ name, value }` in `headers` arrays redact `value` when
  `name` matches those sensitive names (for example `Authorization` or
  `Cookie`); non-sensitive headers retain their values.
- Free-text strings redact credential patterns such as `Bearer <value>` and
  `password=...`/`token=...`/`secret=...`/`apiKey=...` to `[REDACTED]` while
  keeping surrounding text.

Non-sensitive fields, ordering, JSON parseability, and validation behavior must
be preserved.
