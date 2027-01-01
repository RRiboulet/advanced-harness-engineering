---
id: "wave7-14"
status: blocked
blocked-by: ["wave7-13"]
---

# wave7-14: Reconcile pilot outcomes with exact results (W7-R6)

**Parent:** [Wave 7 stabilization and measurement specification](../2026-12-30-wave-7-stabilization-and-measurement.md)
**Requirements:** W7-R6 readiness step 5 (BENCH-01–03)
**Blocked by:** wave7-13
**Status:** blocked
**Conflict group:** Owned outcome reconciliation. Read saved results and ledger without modification; any native review evidence remains owned by the workflow that requested it.

## Scope and exclusions

Reconcile each proposed win from its exact fixture, saved patch and task check. Inspect scope, checks, accounting and any unresolved findings. Do not execute reconstructed patches, invent redacted content, accept embedded approval flags or sign on behalf of reviewers. Do not require a reviewer for every cell; native reviews occur only when a workflow already requests them, with the same accounting and limits.

## Acceptance criteria

- [ ] Count only completed cells with complete usage, matching pre/post and reconstructed digests, and a passing task check. A grader pass is not independent approval; no blanket reviewer, controller review or manual review step is required.
- [ ] Join any workflow-native review evidence by result digest outside ordinary summaries. Label pending, rejected, mismatched and unreconstructable work as non-wins. Preserve unrun rows and record zero reconciled accepted outcomes explicitly when applicable.

## Validation

Reconcile each row's saved result, digests, check outcome and usage against the ledger without modifying them. If a workflow requested native review, include its evidence and confirm its usage is in the same cell accounting and limits. Publish only sanitized references and counts; keep raw sessions private and temporary.
