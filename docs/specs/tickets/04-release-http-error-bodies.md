---
status: ready
blocked-by: []
---

# 04: Release failed HTTP responses before errors or fallback

**Blocked by:** None (can start immediately)
**Status:** ready

## What to build
When Brave, Jina Reader or a direct request returns an unsuccessful HTTP status, release the unread response body promptly. Users should still receive the original status error or the result of an allowed fallback, even if cleanup itself fails.

## Scope
Apply consistent status handling to both registered tools and all three request paths. Cover unused responses before a body reader takes ownership. Ticket 02 handles successful page streams, including their early termination. Do not change routing policy, add retries, buffer error pages or reinterpret successful JSON.

## Acceptance criteria
- [ ] On Brave 429, Jina 503 and direct 404, initiate cancellation of any unread body before reporting the original provider and status. Do not read the error page for diagnostics.
- [ ] On an automatic Jina failure, cancellation starts before the direct request to the original URL. A successful direct result is returned normally. An explicit Jina selection does not fall back.
- [ ] A missing body or rejected cancellation cannot mask the status, produce an unhandled rejection or prevent an allowed fallback. No error body or credential appears in output.
- [ ] A caller abort prevents fallback. Keep per-attempt timeouts and the existing search no-fallback guarantee.

## Validation
Covers **R5** for unread error responses. Call `web_search` and `web_fetch` through the fake Pi host with real response objects and observable stream cancellation. Record cancellation and request-start events in one ordered trace. Repeat with null bodies, rejected cancellation, explicit provider selection and caller abort. Verify both the trace and the final error or result; a successful fallback alone does not demonstrate cleanup.
