---
id: "sanitize-15"
status: blocked
blocked-by: ["sanitize-11", "sanitize-12", "sanitize-32"]
---

# 15: Approve containment and rehearse protected restoration

**Parent:** [Public repository sanitization](../2026-12-21-public-repository-sanitization.md)
**Covers:** **R2**, approval, containment and reversible rehearsal
**Blocked by:** sanitize-11, sanitize-12, sanitize-32
**Status:** blocked

## Scope
- Obtain ticket 32's dated R16 scope decision before containment, then a named owner's approval for scope, chosen containment, protected backup, retention and rollback before rehearsal. Full history remains the default unless ticket 32 explicitly records a current-only exception. Record the private-visibility and rewrite-versus-clean-replacement decisions without treating privacy as sanitization.
- Use the frozen inventories from tickets 11 and 12 to plan an isolated restore drill that proves backup restoration and rollback without exposing sensitive or contaminated objects, history or metadata.

## Exclusions
No live-remote rehearsal, production mutation or rollback that republishes protected material. Approval for this plan and rehearsal is not separate cutover authorization; ticket 20 requires that later explicit approval.

## Acceptance criteria
- [ ] Ticket 32's dated R16 decision precedes containment, and a named owner has approved a consistent scope, containment choice, access-controlled backup, approved retention and rollback plan.
- [ ] An isolated restore drill records successful backup restoration and rollback while keeping sensitive or contaminated refs, objects, history and metadata unexposed; verified clean unchanged blobs/trees are not treated as contamination solely because their OIDs are old.
- [ ] **Failure case:** a missing/late R16 decision or approval, an unprotected backup, rehearsal against a live remote, or rollback that re-exposes sensitive or contaminated refs, objects or metadata stops all dependent work.

## Validation
Manually observe the redacted approval record, isolated restore-drill log, backup-restore evidence and rollback record. Verify access controls and retention manually; do not place protected mappings or restored sensitive content in public evidence.

## Safety boundary
Backups are protected and rollback is rehearsal-only. Independent planning or rehearsal does not authorize production action.
