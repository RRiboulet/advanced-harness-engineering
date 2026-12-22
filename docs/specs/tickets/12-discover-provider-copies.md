---
id: "sanitize-12"
status: ready
blocked-by: []
---

# 12: Discover provider-managed copies

**Parent:** [Public repository sanitization](../2026-12-21-public-repository-sanitization.md)
**Covers:** **R5**, discovery and disposition phase
**Blocked by:** None (can start immediately)
**Status:** ready

## Scope
- Inventory GitHub-managed PR refs, caches, logs/artifacts, forks and other provider copies that may retain or serve pre-sanitization objects.
- Record redacted dispositions, residual retention risk, escalation evidence and a tracked owner action for later reconciliation with ticket 11's protected inventory. Require sensitive objects and contaminated history/metadata to be unreachable from every provider copy that can serve them; verified clean unchanged content-addressed blobs/trees may remain.

## Exclusions
Do not access others' forks without authorization, delete or purge anything, assume provider deletion is immediate, or treat `git ls-remote` as sufficient provider evidence. Do not copy raw identifiers, matched values or leaked-content links into evidence.

## Acceptance criteria
- [ ] Every provider-copy class has an observed inventory entry and a disposition, including copies outside direct repository control.
- [ ] Uncontrolled or unresolved retention is escalated with redacted evidence and a tracked owner action; unresolved items are logged without waiting for a purge.
- [ ] **Failure case:** incomplete discovery blocks dependent planning, and any unaddressed copy that can still serve sensitive or contaminated objects, history or metadata blocks signoff even if branch tips appear clean; do not require removal of verified clean unchanged blobs/trees solely because their OIDs are old.

## Validation
Manually reconcile provider API/ref inventory, cache and artifact reviews, fork observations and escalation responses. A read-only `git ls-remote origin` may supplement, but never replace, those checks.

## Safety boundary
Discovery is read-only and independent work does not authorize production action. Provider retention remains an explicit residual risk until separately resolved.
