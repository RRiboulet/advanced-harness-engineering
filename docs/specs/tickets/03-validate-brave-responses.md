---
status: ready
blocked-by: []
---

# 03: Distinguish invalid Brave responses from empty searches

**Blocked by:** None (can start immediately)
**Status:** ready

## What to build
A caller of `web_search` must be able to tell when Brave found no usable matches and when Brave returned an error or an invalid response. Never present an upstream failure as a successful empty search.

## Scope
Validate successful HTTP responses before filtering individual results. Keep Brave as the only search provider, the current result schema, credential checks, redirect rejection, timeout and cancellation behavior. Ticket 04 covers disposal of non-success HTTP responses; this ticket does not depend on it.

## Acceptance criteria
- [ ] Malformed JSON, null or non-object envelopes, missing or non-array `web.results` (including null), and explicit provider errors reject with `Invalid Brave Search response`. An explicit error takes precedence even when a results array is present.
- [ ] An empty results array or an array with no usable HTTP(S) items yields the existing no-results message and empty details. Do not infer success solely from absent fields.
- [ ] Mixed valid and invalid items retain valid URLs in provider order, up to the requested maximum. Preserve the default of five, supported range of 1–20 and 400-character displayed snippet limit.
- [ ] Non-success HTTP responses keep their status-only error. Neither an API key nor raw provider error text appears in diagnostics. Errors never cause a request to another provider.

## Validation
Covers **R3**. Exercise the registered search tool with offline responses, including HTTP 200 carrying an explicit `ErrorResponse`, an error alongside results, null, missing fields, wrong types, malformed JSON, empty and mixed arrays, and HTTP 429. Assert exact error or success output, structured details and request count. Use sentinel secrets to prove redaction. If a documented successful no-match envelope lacks a results array, capture that specific contract in a fixture before accepting it; never use a blanket missing-field fallback.
