---
id: "sanitize-17"
status: blocked
blocked-by: ["sanitize-11"]
---

# 17: Sanitize the full presentation in isolation

**Parent:** [Public repository sanitization](../2026-12-21-public-repository-sanitization.md)
**Covers:** **R7**
**Blocked by:** sanitize-11
**Status:** blocked

## Scope
- Review and clean every rendered slide, speaker notes, comments, hidden slides/elements, metadata, embedded media/data and model examples in an isolated candidate using ticket 11's inventory.
- Label simulation accurately; substantiate or remove unsupported comparisons/ROI and sensitive benchmark/security detail. Keep the rendered deck consistent with the scanned source, and add and scan all new/changed source and rendered content in the protected inventory.

## Exclusions
No unrelated redesign, visible-text-only scanning, or unrelated attribution removal. Legitimate public attribution remains a separate owner decision.

## Acceptance criteria
- [ ] Every slide and every notes/hidden/comment/metadata/embed/model-example surface has a recorded review and required sanitization, with new/changed content inventoried and scanned.
- [ ] Simulations are accurately labeled, unsupported claims are substantiated or removed, and the rendered deck matches the reviewed source.
- [ ] **Failure case:** hidden or embedded residue, an unsupported claim, an unreviewed surface, or a rendered/source mismatch blocks dependent rehearsal.

## Validation
Manually perform a slide-by-slide comparison of protected source and rendered output, explicitly checking notes, comments, hidden content, embeds, metadata and model examples. Record redacted dispositions and mismatches only.

## Safety boundary
Use isolated copies and protected review evidence. Independent presentation work does not authorize production action.
