---
status: ready
blocked-by: []
---

# 02: Return useful page previews within fixed resource limits

**Blocked by:** None (can start immediately)
**Status:** ready

## What to build
For both Jina Reader and direct fetches, return a readable prefix of a large page without downloading and retaining the entire response. Neither an oversized heading nor a long URL should crowd the useful text out of the result.

## Scope
Bound successful page streams, decode text incrementally and apply the same limits to displayed output and structured details. Own cancellation and reader release for streams opened here, independently of ticket 04's handling of unread HTTP error bodies. Leave Brave JSON and HTML link interpretation unchanged. Ticket 05 will use the bounded input and URL rules.

## Acceptance criteria
- [ ] Retain and process at most 256 KiB of decompressed body bytes per attempt, even with missing or inaccurate length headers. Stop reading and cancel excess input. Release the reader on completion, early exit, abort and read failure.
- [ ] Preserve multibyte characters across chunks and omit any incomplete trailing character at a byte cutoff. Mark a cut preview with `…[truncated]` without marking an otherwise complete short response. A truncated Reader preview is a success, not grounds for direct fallback.
- [ ] Honor smaller positive `WEB_FETCH_MAX_CHARS` values. Keep the default and ceiling at 12,000 body characters, excluding the marker. Limit titles to 256 characters and keep the HTML title out of the body.
- [ ] A 53,000-character HTML title followed by a short paragraph still produces a useful heading and that paragraph. A single long line still yields a readable prefix.
- [ ] Omit resolved URLs longer than 2,048 characters rather than clipping them. They consume no slot in the 20-link limit. Preserve the existing result shape and apply all field limits to both visible text and details.
- [ ] Caller cancellation during a read stops the stream and never starts another request. Per-attempt timeout handling remains effective.

## Validation
Covers **R2** and the active-reader portion of **R5**. Through the registered `web_fetch` tool, supply instrumented, pull-driven response streams for both providers. Check pulls, cancellation, released locks, request counts, text and details. Include a 512 KiB stream without a length header, exactly 256 KiB with no other truncation, a chunk crossing the cap, split UTF-8, an abort, a read error, a smaller text cap, oversized metadata and links at and above the URL limit. Assert excess input is not read to EOF; output length alone is not proof.
