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

## PR #2 remediation amendment — observed at `1851f62`

### Objective
Close the additional PR #2 review findings without reopening R1–R5: restore a reviewable branch base, bound Brave JSON independently of page previews, apply one destination-safety policy, and complete the copied-source notices. This amendment records the requirements, maintainer approval, and earlier verification status; it does not itself perform implementation, reviews, publication, or a merge.

### Current observed at `1851f62`
The focused web-search suite passes all 91 existing tests, but inspection at this head found:
- Read-only history inspection shows `1851f62` merging `origin/dev` (`08508fa`) into the feature tip (`f7ff660`), the checker's `foreign-commits` shape rather than a single feature lineage.
- `searchBrave` awaits unbounded `response.json()` and returns unbounded titles/snippets; its URL check does not reject credentials or overlong URLs. Only the displayed snippet is clipped to 400 characters.
- Markdown URL handling accepts credential-bearing HTTP(S) destinations and can leave a rejected destination in page text; HTML and the `web_fetch` target already reject credentials and non-HTTP(S) URLs.
- `.pi/lib/html-entities.ts` identifies CPython 3.11.2 and retains the inline PSF license, but root `NOTICE.md` has no CPython/PSF row and `licenses/` has no corresponding license file.

**Maintainer approval recorded:** The maintainer explicitly said **“approve all continue”** for the Brave remediation limits and destination policy: **1 MiB of transport-decoded Brave response-body bytes, 256 title characters, 2,048 retained `details.content` characters, and 2,048 URL characters (reject overlong URLs, never truncate)**. The existing **400-content-character displayed snippet plus its existing marker remains unchanged**. Credential-bearing destinations must be rejected consistently for Brave results and recognized Markdown inline destinations. This approval covers R7/R8; the original page-budget assumptions remain separate and unchanged.

**Ticket status:**
- **06 done:** earlier verification recorded head `97a5d2a` with a tree identical to `1851f62`, manual `range-diff` accounting for 8/8 feature patches, and `node tools/branch-base.mjs` reporting `correct`.
- **09 done:** `NOTICE.md` and the exact PSF license at `licenses/cpython-3.11.2.LICENSE` were independently verified.
- **07 and 08 done:** their approved implementation and integrated offline checks are complete, including the R8 Markdown line-ending follow-up.
- **10 blocked:** publication is authorized but has not yet been performed under the local-commit-only instruction; matching committed-head CI and both required reviews remain pending.

### Required behavior (continued)
6. **Repair the PR #2 branch topology without losing feature work.**
   - **Acceptance:** On a later clean remediation branch, rebase the existing PR #2 commits onto freshly fetched `origin/dev`; preserve every pre-rebase feature patch and add only the intended remediation commits. `node tools/branch-base.mjs` exits 0 with `correct`, and `git log --oneline origin/dev..HEAD` contains no `dev` or merge commits foreign to PR #2.
   - **Failure case:** Merging `dev` again, resolving a conflict by dropping a feature hunk, or bypassing the checker leaves foreign history or changes the feature diff; stop for review rather than forcing a green result.
   - **Boundary:** Do not edit the checker/tests to hide the classification, use `--no-verify`, or treat a successful rebase alone as proof. If PR #2 has already merged, record that fact instead of rebasing it.
   - **Check:** For the observed topology, run these later (not as part of this spec-only change), then manually inspect `range-diff` for lost or unexpected hunks:
     ```sh
     git fetch origin dev
     git rebase --onto origin/dev 08508fa feat/brave-web-search
     git range-diff 8ae4e57..f7ff660 origin/dev..HEAD
     git log --oneline origin/dev..HEAD
     node --test tools/branch-base.test.mjs
     node tools/branch-base.mjs
     git diff --check
     ```
7. **Stream and bound Brave JSON separately from page reads.**
   - **Acceptance:** Use a dedicated incremental Brave body reader, not `readPage` or `WEB_FETCH_MAX_CHARS`, with the approved 1 MiB limit measured after transport decompression and before `JSON.parse`. Exactly 1 MiB followed by EOF is parseable; any excess byte initiates cancellation before parsing and returns only `Invalid Brave Search response`. Bound the existing `title` and `details.content` strings to 256 and 2,048 characters respectively before formatting or `toolResult` (including any marker in those totals), without splitting a surrogate pair. Reject a parsed URL over 2,048 characters rather than clipping it; keep the visible snippet at 400 content characters plus the existing marker. Visible text and `details` must use the same bounded values.
   - **Failure case:** A missing body, malformed JSON, a stream read failure, or overflow must not expose raw JSON, provider diagnostics, or `BRAVE_API_KEY`, and cleanup failure must not replace the safe error. Caller abort/timeout remains an abort/timeout, releases the reader/listener, and never parses a partial body or starts a fallback. Overflow must be observable as `cancel` before any parse call.
   - **Boundary:** This is a new Brave JSON budget, not a change to the 256 KiB page budget, 12,000-character page text cap, 20-link cap, Brave `max` range, or retry policy. R3 envelope validation and R5 status-only HTTP errors remain. No raw response body or new public result field is returned. The existing short-extra snippet test remains unchanged: its 405-character details snippet is below the approved details cap, while its displayed snippet remains 400 plus marker.
   - **Check:** Add instrumented stream fixtures for a missing body, exact-limit EOF, limit-plus-one, split UTF-8, malformed JSON, read error, abort, and rejected/pending cancellation; assert pull/cancel/parse order and both output shapes. Run:
     ```sh
     node --test --test-name-pattern='web_search|Brave' .pi/extensions/subagent/test/web-search.test.ts
     node --test --test-name-pattern='counts only usable results toward max and clips only displayed snippets' .pi/extensions/subagent/test/web-search.test.ts
     ```
8. **Reject unsafe destinations consistently without turning text into links.**
   - **Acceptance:** Apply the HTML/`web_fetch` target predicate to Brave results and every recognized Markdown inline destination: parsing must succeed, the resulting protocol must be HTTP(S), `username` and `password` must be empty, and the emitted parsed URL must satisfy the approved length limit. Invalid Brave items are skipped without consuming `max`; an array with no usable items remains a successful empty search. For Markdown, omit rejected destinations from `details.links` and `Linked pages`, retain the inline label in the title/body, and do not consume one of the 20 link slots. Valid existing Markdown links and their source text remain intact; use one validated value for structured links and formatted link lists.
   - **Failure case:** When parsed as a destination, a credential-bearing, malformed, non-HTTP(S), or overlong URL must not appear in any returned text or `details` (including Markdown `content`), structured links, or formatted linked pages. A rejected recognized inline link with label `label` and destination `https://user:pass@example.org` leaves `label`, not the credential-bearing destination. Arbitrary prose, code, a bare URL, or a parenthesized URL that is not a recognized inline Markdown destination remains ordinary text and creates no link.
   - **Boundary:** Validation is local: no fetched linked pages, redirects, new tool/provider/option, new registration slot, crawling, or general outbound-network policy. Align validation with HTML/target handling and recognize inline Markdown label/destination forms, including unsafe schemes for rejection; do not broaden scope to reference-style links, images, autolinks, or relative-Markdown resolution. Reject a relative inline destination with its label retained rather than resolving or emitting it. Arbitrary prose remains text, while HTML entity decoding and valid absolute HTTP(S) extraction remain covered by R4. Indented-code termination and heading-trailer removal must use consistent LF, CRLF, and lone-CR boundaries without changing code literals or bypassing validation of recognized links after code.
   - **Check:** Extend the public-tool tests with Brave and direct/Jina Markdown fixtures for credentials in either component, invalid URLs, `file:`/`javascript:`, exact/over-limit URLs, labels, heading links, arbitrary prose/code, slot counts, and fetch call count. Cover all three line endings for indented code followed by safe/unsafe links and optional titles, plus oversized-heading trailers. Run `node --test --test-name-pattern='destination|Markdown|web_search' .pi/extensions/subagent/test/web-search.test.ts` and manually inspect both `content[0].text` and `details`.
9. **Complete CPython attribution and license retention.**
   - **Acceptance:** Add a root `NOTICE.md` row identifying CPython 3.11.2 `Lib/html/entities.py` (`html.entities.html5`) and `Lib/html/__init__.py` (`_invalid_charrefs`), the PSF copyright, and a link to a complete PSF License Version 2 text at `licenses/cpython-3.11.2.LICENSE`. Retain the existing source URL, CPython version/file attribution, change summary, and inline PSF notice in `.pi/lib/html-entities.ts`.
   - **Failure case:** A root notice without the license file, a pointer that replaces the inline notice, or an unattributed copied table leaves the provenance incomplete; do not relicense unrelated repository code.
   - **Boundary:** This documents the vendored data only; it adds no Python runtime, package dependency, or network setup step.
   - **Check:** Run `test -s licenses/cpython-3.11.2.LICENSE && grep -nE 'CPython 3\.11\.2|Python Software Foundation|PSF' NOTICE.md .pi/lib/html-entities.ts licenses/cpython-3.11.2.LICENSE`, then manually compare the license and source rows with the inline header and `git diff -- NOTICE.md licenses/cpython-3.11.2.LICENSE .pi/lib/html-entities.ts`.

### Scope, interfaces, decisions, and risks
- R1–R5 and their valid-input behavior remain in force. In particular, the original non-goal that the **page** byte budget is not a Brave JSON limit is compatible with requirement 7's **separate** Brave budget. R3's invalid-item filtering/empty-search rule and R4's valid Markdown extraction remain; unsafe destinations are simply unusable. No new provider, credential, tool name, per-call option, retry, browser, crawling, or outbound-policy work is authorized.
- Keep public schemas and result shapes unchanged: `web_search` details remain `{ title, url, content }[]`; `web_fetch` details remain `{ title, content, links }`. Keep existing text headings, numbering, aliases, timeout behavior, and `Linked pages` formatting. Internal helpers may change, but no private helper export or additional I/O is needed.
- **Agreed compatibility and approved remediation limits:** Brave-only/key handling, redirect rejection, 1–20/default-five results, the existing displayed 400-content-character snippet plus marker and short-extra regression, and the existing public shapes remain unchanged. The maintainer has approved the R7/R8 numeric budgets and URL/credential rejection policy recorded above; implementation may proceed. The already-open original page limits remain governed by the original assumptions and are not approved by this amendment.
- **Risks to review explicitly:** rebase conflicts or context-only `range-diff` output can conceal a dropped hunk; stream cutoff/cancellation can mask abort or leak diagnostics; URL canonicalization and Markdown label rewriting can change valid text or create links from prose; duplicated license text can drift. Tests and reviewer inspection must cover these paths, not just green happy-path fixtures.

### Final offline checks and same-head review gate
For the integrated R6–R9 and Markdown line-ending remediation, use linked Pi dependencies and mocked fetch only (no live Brave, Jina, or user URLs):

```sh
bash .pi/extensions/subagent/test/setup-deps.sh
node --test .pi/extensions/subagent/test/web-search.test.ts \
  .pi/extensions/subagent/test/extension-load.test.ts
node --test tools/branch-base.test.mjs
node tools/branch-base.mjs
node tools/quality-gate.mjs --stage final_gate --keep-going
git diff --check
git status --short
```

Record `git rev-parse HEAD` beside the results. Both the **`reviewer` and `security-reviewer`** must review that exact head, and PR #2 CI must report success for that same head; compare it with `gh pr view 2 --json headRefOid --jq .headRefOid` and run `gh pr checks 2`. If either review requests changes or the head moves, repeat the affected offline checks, both reviews, and CI on the new head—do not rely on approvals or green checks from `1851f62` or an earlier tip.
