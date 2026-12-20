---
status: ready
blocked-by: ["02"]
---

# 05: Return the links intended by a fetched HTML document

**Blocked by:** 02 — Return useful page previews within fixed resource limits
**Status:** ready

## What to build
Direct HTML fetches should return the same destinations a reader would follow, accounting for redirects, document bases and valid attribute syntax. A page must not invent links from text that only resembles an anchor.

## Scope
Use ticket 02's bounded page prefix and resolved-URL limits. Change direct HTML extraction and resolution only. Preserve Jina Reader and plain-text Markdown extraction. Do not execute scripts, follow extracted links, require a browser or rely on an undeclared parser dependency.

## Acceptance criteria
- [ ] Use the final response URL after redirects, or the requested URL when it is unavailable. Resolve the first base element with an `href` against that URL. If unusable, use the response URL instead; ignore later bases.
- [ ] On a redirected page with base `/docs/`, both `href="intro"` and `href = "help"` resolve under `/docs/` on the final origin. Handle relative bases, case variations, quoted and unquoted attributes, whitespace and character references.
- [ ] Ignore comments, scripts, styles, `data-href` lookalikes and non-HTTP(S) destinations. Preserve the first 20 distinct usable resolved URLs in document order. Duplicates and overlong URLs do not consume slots.
- [ ] Visible links and structured details agree on destinations and ordering. Extraction causes no additional HTTP requests. Existing Markdown behavior and preview bounds remain intact.

## Validation
Covers **R4** and its interaction with **R2**. Invoke the registered direct fetch tool with offline HTML responses and controlled final URLs. Check exact ordered link lists, visible output and request counts for redirects, absent, invalid, relative and multiple bases, entity-encoded queries, anchor lookalikes and more than 20 candidates. Include a link beyond the byte cutoff and a Markdown control. Run the existing strict ESM loading and registration checks to verify compatibility with the bundled Pi installation.
