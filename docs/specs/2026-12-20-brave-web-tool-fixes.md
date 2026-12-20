# Fix the five Brave Search and page-fetch review findings

## Objective
Users who opt out of Jina Reader must be able to trust that choice. A large page should yield a useful, bounded preview, not exhaust memory or hide the answer. Search failures must be distinguishable from empty results, links must point to the intended pages, and failed requests must release their resources.

## Current behavior
The independent review of `feat/brave-web-search` at `f68be90` reproduced all five cases offline. The nine existing web-tool tests pass at that revision but do not cover these cases.

| ID | Evidence from the review | Why it happens in `.pi/extensions/web-search.ts` |
| --- | --- | --- |
| R1 | With `FETCH_PROVIDER=direct`, a call specifying `jina` still sent the URL to Jina, contrary to `README.md:101`. | The call argument takes precedence over the environment (lines 123–130). |
| R2 | A 524,288-byte page was read in full. A 53,000-character title left only a truncation marker visible and remained intact in `details`. | The page is buffered before truncation, and metadata bypasses the content limit (lines 89–106). |
| R3 | HTTP 200 with JSON `null`, an explicit `ErrorResponse`, or null `web.results` produced “No web results”. | Missing or null results default to an empty array (lines 36–41, 70). |
| R4 | With a document base of `/docs/`, `href="intro"` resolved to `/intro` and `href = "help"` disappeared. | A pattern matches only some anchor spellings and ignores the document base (lines 100–103). |
| R5 | After Jina returned 503 and direct fetch succeeded, the first response body was neither consumed nor cancelled. | Non-success statuses throw before releasing the body (lines 34, 91, 130–133). |

## Required behavior
1. **R1 — Honor the direct-only setting (high).** Normalize the environment value by trimming and lowercasing it. Treat blank or unset as `auto`. Reject any other unsupported value before network I/O, even when the caller supplies a provider. Follow this routing table; “direct” means fetch the requested URL without routing it through Jina.

   | `FETCH_PROVIDER` | No argument | `provider: "direct"` | `provider: "jina"` |
   | --- | --- | --- | --- |
   | unset, blank, `auto` | Jina, then direct on failure | direct | Jina only |
   | `jina` | Jina only | direct | Jina only |
   | `direct` | direct | direct | direct |

   Only automatic mode may retry, once, against the original URL. Never retry after caller cancellation. Document the precedence and direct-only guarantee in the README and tool description.
2. **R2 — Bound page reads and output (high).** For both page providers, retain and process at most 256 KiB of response-body bytes per attempt, measured after transport decompression. Stop reading and cancel the remaining stream when the limit is reached with more data available. Do not rely on `Content-Length`. Return a useful prefix with `…[truncated]` when input or text is cut; truncation is a successful preview, not a fallback trigger. Do not split UTF-8 characters at a chunk boundary. Preserve the existing `WEB_FETCH_MAX_CHARS` behavior (default and ceiling 12,000 characters, excluding the marker). Cap titles at 256 characters and omit resolved URLs over 2,048 characters rather than clipping them into different destinations. Apply bounds to both the displayed result and `details`. An oversized title must not displace the body; show a useful heading and body prefix even for a single long line.
3. **R3 — Distinguish invalid Brave responses from no matches (medium).** Reject malformed JSON, non-object envelopes, explicit provider errors even on HTTP 200, and missing, null or non-array `web.results` with `Invalid Brave Search response`. Preserve status-only errors for non-success HTTP responses. A valid results array with no usable HTTP(S) items is a successful empty search. Keep filtering individual invalid URLs; never retry a search with another provider or expose a token or raw error body.
4. **R4 — Resolve direct HTML links as the document intends (medium).** Use the final response URL after redirects, falling back to the requested URL when unavailable. Resolve the first HTML `base` element with an `href` against that URL; ignore later bases and fall back to the response URL if the first base is unusable. Recognize actual anchor `href` attributes regardless of case, quoting or whitespace around `=`. Decode HTML character references before resolving. Ignore lookalikes in comments, scripts, styles and `data-href`. Keep the first 20 distinct, usable HTTP(S) URLs in document order. Preserve Reader and plain-text Markdown link extraction. Extracting links must not fetch them.
5. **R5 — Release unused responses (medium).** On non-success HTTP responses from Brave, Jina or direct fetch, initiate cancellation of any unread body before throwing or starting fallback. Do not buffer an error page for diagnostics. Missing bodies and cleanup failures must not replace the original status error or block an otherwise permitted fallback. Release stream readers on early exit, cancellation and read errors. Preserve caller abort and per-attempt timeout handling.

## Non-goals
No new providers, credentials, tool names, per-call options, retry loops, browser execution, crawling or general outbound-network policy. Do not change how Pi chooses between bundled and separately installed tools. The page byte budget is not a new limit on Brave search JSON. The five independent harness fixes are outside this change.

## Constraints
- Keep `web_search` Brave-only, with `BRAVE_API_KEY` sent only to Brave, redirects rejected, the existing 1–20 range, default of five, and 400-character displayed snippets. `web_fetch` stays keyless and rejects credential-bearing and non-HTTP(S) targets before I/O.
- Preserve the existing text content and structured details shapes, timeout settings and aliases, strict ESM loading, and registration on `session_start`. Existing tool owners retain precedence.
- Use offline, deterministic tests. No real search key, user URLs, provider traffic or new setup step should be required.

## Design decisions
- Resolve the routing policy once before dispatch. Direct-only is an operator restriction, not a default the model can override. Select direct rather than rejecting a conflicting request because the requested page can still be fetched without the intermediary.
- Share response-status handling across the three request paths. Keep a separate bounded page reader for text and HTML; decode incrementally, then extract from the bounded prefix. Do not rely on the final Pi output truncator to limit downloads or structured metadata. Keep title text out of the extracted HTML body so an oversized title is not counted twice.
- Validate the Brave envelope before filtering individual items. An explicit error takes precedence over any results in the same response.
- Use HTML-aware attribute extraction, not another exact-spelling match. Choose an approach compatible with the bundled Pi installation; do not rely on an undeclared transitive parser. Keep parsing separate from URL resolution and deduplication.

## Test seams
Extend `.pi/extensions/subagent/test/web-search.test.ts`. Start the real extension through `createFakeHost`, fire `session_start` and invoke the registered tools with `host.callTool`. Mock only `globalThis.fetch` and the test environment. Inspect request order, headers, errors, visible text and `details`. Use real `Response` objects and instrumented `ReadableStream` sources to observe pulls, cancellation and fallback order. This exercises the public behavior without exporting private helpers. Keep `.pi/extensions/subagent/test/extension-load.test.ts` as the strict ESM integration check.

## Acceptance criteria
- [ ] **R1:** All routing-table cells pass, including mixed-case and padded environment values. Conflicting `direct`/`jina` sends only one direct request. Invalid configuration sends none. Caller abort never starts a second request.
- [ ] **R2:** For each page provider, a chunked 512 KiB fixture without a length header stops before EOF and records cancellation. Test the exact byte boundary, an over-budget chunk, split multibyte text, and a smaller configured text cap. Short responses have no spurious marker.
- [ ] **R2:** A 53,000-character HTML title followed by a short paragraph still displays that paragraph. Check title, body and link limits in `details` as well as visible output. An overlong URL does not consume a link slot. A truncated Reader response does not trigger a direct request.
- [ ] **R3:** The three reviewed malformed envelopes, missing results, wrong types and an explicit error alongside results fail safely. An empty array succeeds with empty details. Mixed valid and invalid items preserve order and `max`. Neither a sentinel secret nor a provider error body appears in failures.
- [ ] **R4:** A redirected page with base `/docs/` and the two reviewed anchors produces `/docs/intro` and `/docs/help` on the final origin. Cover a relative base, absent or invalid base, multiple bases, entity-encoded query strings, unquoted attributes, lookalikes, duplicates, unsafe schemes and the 20-link limit.
- [ ] **R5:** For Brave 429, Jina 503 and direct 404, observe cancellation of the unread body. In automatic mode verify cancellation starts before the direct request. Repeat with a null body and rejected cancellation; preserve the status or fallback result. Abort during a page read releases the reader and makes no follow-up request.
- [ ] **R1–R5:** Existing tests remain green; the README, tool descriptions and actual behavior agree. No duplicate registrations or new import-time side effects.

## Verification
From the repository root, link the installed Pi dependencies if needed. Add the offline regressions before changing each behavior and confirm they fail for the reasons above at `f68be90`. Then run:

```sh
bash .pi/extensions/subagent/test/setup-deps.sh
node --test .pi/extensions/subagent/test/web-search.test.ts \
  .pi/extensions/subagent/test/extension-load.test.ts
node tools/branch-base.mjs
node tools/quality-gate.mjs --stage final_gate --keep-going
git diff --check
```

Record focused and full-gate outcomes separately. Compare failures outside the changed tools with the same base and environment rather than attributing existing harness failures to the web extension.

## Open assumptions
- **Resource budgets (maintainer, medium):** 256 KiB input, 256 title characters and 2,048 characters per link are proposed limits, not existing Pi defaults. They trade completeness on large pages for bounded processing. The existing 12,000-character body and 20-link ceilings remain unchanged.
- **Empty Brave responses (provider contract, medium):** The known valid empty fixture has an explicit empty results array. If Brave documents a successful no-match envelope without that array, the implementer should add a representative fixture and recognize that specific shape rather than treating every missing field as success.
