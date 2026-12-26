---
id: "07"
status: done
blocked-by: []
---

# 07: Stream and bound Brave responses and retained fields

**Parent:** [Amended Brave web-tool specification](../2026-12-20-brave-web-tool-fixes.md)
**Blocked by:** None (no ticket dependencies)
**Status:** done
**External approval:** Recorded in the parent specification: the maintainer explicitly said **“approve all continue”** for 1 MiB of transport-decoded Brave body bytes, 256 title characters, 2,048 retained `details.content` characters, and the shared 2,048-character URL limit (reject, never truncate). The existing 400-content-character displayed snippet plus marker remains unchanged. Implementation is approved; no further numeric-approval gate remains.

## Completed work
Covers **R7**, amendment item **7**. The approved Brave stream, retained-field bounds, and shared URL-policy integration are complete in the working tree based on committed head `97a5d2a`; the approved limits and public result shapes remain unchanged.

## Verification record
- Focused web-search/extension-load validation passed: **173 tests** (integrated R7/R8 evidence).
- Full `final_gate` passed: **1,799 passed, 0 failed**; `node tools/branch-base.mjs` reported `correct`.
- Both `reviewer` and `security-reviewer` cleared blocking findings on the **working diff**. These are not matching published-commit reviews: remote PR #2 head remains `1851f62`, so ticket 10 remains blocked.
- This was working-tree evidence on `97a5d2a`, not same-head publication evidence; no commit or push is recorded here.

## What to build
Covers **R7**, amendment item **7**. Add a dedicated incremental Brave JSON body reader, separate from `readPage` and `WEB_FETCH_MAX_CHARS`, and bound the retained Brave fields before formatting or `toolResult`.

## Scope
- Own Brave stream pulls, byte accounting after transport decompression, cancellation and reader/listener release, safe JSON parsing errors, and the title/details-snippet bounds. Keep visible text and `details` on the same bounded values.
- Ticket 08 owns destination URL validation and filtering, including the shared 2,048-character URL length used here. Ticket 07 consumes that policy for parsed Brave URLs; it must not create a competing URL policy.
- Tickets 07 and 08 can both edit `.pi/extensions/web-search.ts` and `.pi/extensions/subagent/test/web-search.test.ts`. Coordinate overlapping hunks and rerun focused tests after integration; this shared-file conflict risk is **not** a ticket dependency.

## Exclusions
Do not change the 256 KiB page budget, 12,000-character page cap, 20-link cap, Brave `max` range, retry policy, R3 envelope validation, or R5 status-only HTTP errors. Do not return a raw response body or add a public result field. The approved numeric limits must not be changed without a new maintainer decision.

## Acceptance criteria
- [x] A valid exactly-1 MiB body followed by EOF is parseable; any excess byte initiates `cancel` before `JSON.parse` and returns only `Invalid Brave Search response`. The limit is measured after decompression and before parsing, not through page-reading helpers.
- [x] Missing bodies, malformed JSON, stream read failures, and overflow never expose raw JSON, provider diagnostics, or `BRAVE_API_KEY`; cleanup failure cannot replace the safe error. Overflow is observable as cancellation before any parse call.
- [x] `title` is at most 256 characters and `details.content` at most 2,048 characters, including any marker and without splitting a surrogate pair. The visible snippet remains 400 content characters plus the existing marker; visible text and details use the same bounded values. The existing 405-character short-extra details fixture remains unchanged and its displayed snippet remains 400 plus marker.
- [x] A parsed URL over the approved 2,048-character limit is rejected rather than clipped, using the filtering policy owned by ticket 08.
- [x] Caller abort/timeout remains an abort/timeout, releases the reader/listener, never parses a partial body, and starts no fallback. Rejected or pending cancellation cannot mask the required safe outcome.

## Validation
Use the registered tool through `createFakeHost`, mocking only fetch and the test environment. Add instrumented stream fixtures for a missing body, exact-limit EOF, limit-plus-one, split UTF-8, malformed JSON, read error, abort, and rejected/pending cancellation; assert pull/cancel/parse order and both output shapes. Use sentinel secrets and no live provider traffic. Run exactly:

```sh
node --test --test-name-pattern='web_search|Brave' .pi/extensions/subagent/test/web-search.test.ts
node --test --test-name-pattern='counts only usable results toward max and clips only displayed snippets' .pi/extensions/subagent/test/web-search.test.ts
```

The maintainer approval is recorded above and in the parent specification; record test outcomes separately. Green tests do not expand the approved limits.
