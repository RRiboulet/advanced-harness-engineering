---
id: "sanitize-32"
status: ready
blocked-by: []
---

# 32: Decide historical scope before containment or delivery

**Parent:** [Public repository sanitization](../2026-12-21-public-repository-sanitization.md)
**Covers:** **R16**, logically first
**Blocked by:** None (can start immediately)
**Status:** ready

## Scope
- Before R11 or any containment/delivery, record a dated decision by a named owner. Select either full sanitization of every advertised ref and all reachable history (the default), or an explicit current-only exception listing the exact approved ref/OID scope, rationale, residual risk, and review/expiry.
- A current-only decision requires explicit dated acceptance, states that history is **not cleared**, and dispositions every otherwise applicable R1–R15 gate and mandatory final R9/R10. It does not declassify material, authorize publication, prove erasure, or silently waive a gate.
- Keep the decision and exact mappings protected; publish only redacted outcomes. Maintain all 16 traceability rows from this decision through final clearance.

## Exclusions
No containment, rewriting, commit/push, hosted activation, merge, release, or permission grant is authorized by this ticket. Missing or ambiguous scope leaves full history required. Unapproved expansion, tip-only clearance wording, and omission or implicit waiver of any requirement are prohibited.

## Acceptance criteria
- [ ] A named owner and date are recorded before R11 and before any containment/delivery. The decision selects full advertised-ref/reachable-history sanitization, or explicitly accepts an exact current-only ref/OID scope with rationale, residual risk, review/expiry, and an unambiguous statement that historical exposure remains uncleared.
- [ ] The decision dispositions every otherwise applicable R1–R15 gate and final R9/R10 without silent omission or waiver. Before final R10, every R1–R16 row has evidence or an explicit owner-approved not-applicable rationale, and any unresolved historical risk is repeated in the final report.
- [ ] **Negative tests/failure cases:** a missing or late owner/date/scope, ambiguous tip-only clearance, unapproved scope expansion, silent R1–R15 or R9/R10 waiver, or current-only wording presented as historical clearance blocks dependent work.

## Validation
Manually inspect the protected dated decision before any dependent ticket starts and reconcile any current-only OIDs with the approved protected inventory. If fresh read-only confirmation is needed, use `git ls-remote --symref "$APPROVED_URL"` in the approved protected setting; retain raw output privately and publish only redacted comparisons. Cross-check the 16-row traceability matrix before final R10.

## Safety boundary
This is a decision record, not signoff or production authorization. Full advertised-ref/reachable-history sanitization remains the default, and only the named owner may accept a documented residual risk.
