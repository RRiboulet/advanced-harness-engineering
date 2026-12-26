---
id: "08"
status: done
blocked-by: []
---

# 08: Reject unsafe destinations without turning text into links

**Parent:** [Amended Brave web-tool specification](../2026-12-20-brave-web-tool-fixes.md)
**Blocked by:** None (no ticket dependencies)
**Status:** done
**External approval:** Recorded in the parent specification: the maintainer explicitly said **“approve all continue”** for the shared 2,048-character URL limit (reject overlong URLs, never truncate) and consistent credential rejection. The related Brave limits are 1 MiB of transport-decoded body bytes, 256 title characters, and 2,048 retained `details.content` characters; the existing 400-content-character displayed snippet plus marker remains unchanged. Implementation is approved; no further numeric-approval gate remains.

## Completed work
Covers **R8**, amendment item **8**. The shared destination-safety policy is complete for Brave results and recognized Markdown inline destinations in the working tree based on committed head `97a5d2a`; unsafe destinations are rejected without clipping or link-slot consumption.

## Verification record
- Focused web-search/extension-load validation passed: **173 tests** (integrated R7/R8 evidence).
- Full `final_gate` passed: **1,799 passed, 0 failed**; `node tools/branch-base.mjs` reported `correct`.
- Both `reviewer` and `security-reviewer` cleared blocking findings on the **working diff**. These are not matching published-commit reviews: remote PR #2 head remains `1851f62`, so ticket 10 remains blocked.
- This was working-tree evidence on `97a5d2a`, not same-head publication evidence; no commit or push is recorded here.

## What to build
Covers **R8**, amendment item **8**. Apply one destination-safety policy to Brave results and every recognized Markdown inline destination, while retaining safe labels and ordinary prose.

## Scope
- Own URL parsing, filtering, and the emitted validated value for Brave results and recognized Markdown inline destinations, including the 2,048-character length shared with R7. Align this predicate with HTML/`web_fetch` target handling: parsing succeeds, protocol is HTTP(S), `username` and `password` are empty, and length is within the approved 2,048-character limit.
- Ticket 07 owns the separate Brave byte stream and retained title/snippet bounds; it consumes this ticket's URL policy rather than owning a second filter.
- Tickets 07 and 08 can both edit `.pi/extensions/web-search.ts` and `.pi/extensions/subagent/test/web-search.test.ts`. Coordinate overlapping hunks and rerun focused tests after integration; this shared-file conflict risk is **not** a ticket dependency.

## Exclusions
Validation is local: do not fetch linked pages, follow redirects, crawl, add a provider/tool/option/registration, or create a general outbound-network policy. Do not broaden Markdown handling to reference-style links, images, autolinks, or relative-Markdown resolution. Arbitrary prose, code, bare URLs, and unrecognized parenthesized URLs remain ordinary text.

## Acceptance criteria
- [x] Malformed, credential-bearing, non-HTTP(S), relative inline, and over-2,048-character destinations are rejected, never clipped. Invalid Brave items are skipped without consuming `max`; an array with no usable items remains a successful empty search.
- [x] For a rejected recognized Markdown inline link, omit its destination from `details.links` and `Linked pages`, retain its inline label in the title/body, and consume no part of the 20-link slots. A label `label` with `https://user:pass@example.org` leaves `label`, not the credential-bearing destination.
- [x] **Failure case:** a rejected destination appears nowhere in returned text or `details`, including Markdown `content`, structured links, and formatted linked pages. Valid absolute HTTP(S) links and their source text remain intact, and one validated value drives both structured links and formatted lists.
- [x] Arbitrary prose, code, a bare URL, or a parenthesized URL that is not a recognized inline destination creates no link. Relative inline destinations are rejected with their labels retained, not resolved or emitted. HTML entity decoding and valid absolute extraction remain covered by R4.

## Validation
Extend public-tool tests with Brave and direct/Jina Markdown fixtures for credentials in either component, invalid URLs, `file:`/`javascript:`, exact/over-limit URLs, labels, heading links, arbitrary prose/code, slot counts, and fetch call count. Manually inspect both `content[0].text` and `details`, including rejected-destination absence and label retention. Run exactly:

```sh
node --test --test-name-pattern='destination|Markdown|web_search' .pi/extensions/subagent/test/web-search.test.ts
```

Use offline fixtures only. The maintainer approval is recorded above and in the parent specification; record test outcomes separately. Passing tests do not expand the approved policy.
