---
id: "pr8-11"
status: blocked
blocked-by: ["pr8-07"]
---

# pr8-11: Preserve pending context updates and unique permission-transition deltas

**Parent:** [Remediate PR #8 review blockers](../2026-12-23-pr8-review-remediation.md)
**Requirements:** R14, R15
**Phase:** 2
**Blocked by:** pr8-07 (Phase 1 checkpoint)
**Status:** blocked

## What to build
Keep undelivered context updates across a non-compaction catalog structure-version rebuild by rebasing pending state or republishing authoritative snapshots. Give each permission transition a distinct delta identity tied to policy revision/transition, not only rule ID/state, so restrict → reset → restrict emits a new final restriction delta.

## Scope / Owned files
- `.pi/extensions/orchestrator/context-delta.ts` pending retention on rebuild and delta ID derivation
- `.pi/extensions/orchestrator/policy.ts` permission delta producer if transition identity is supplied there
- Focused tests: `context-delta-delivery.test.ts`, `orchestrator-context-deltas.test.ts`

## Exclusions
Do not change compaction semantics, structural catalog entries, secret redaction, or arbitrary unrelated delta kinds. Do not replay historical deltas into a new structure version.

## Acceptance criteria
- [ ] Publishing an active skill/permission delta, then triggering a non-compaction catalog rebuild before delivery, preserves or authoritatively republishes the state; no silent loss occurs and unchanged state still emits no delta.
- [ ] Restrict → reset → restrict for the same rule emits three changed-state deltas (one per transition); the last describes the restriction and replaying the same transition ID is suppressed.
- [ ] Delta payloads remain secret-free, bounded, ordered, and compatible with existing context-delta delivery tests.

## Validation
Run from the repository root after pr8-07:

```sh
node --test \
  .pi/extensions/subagent/test/context-delta-delivery.test.ts \
  .pi/extensions/subagent/test/orchestrator-context-deltas.test.ts
git diff --check
```

Shared-file note: `policy.ts` is shared with pr8-08 and pr8-14 in Phase 2; coordinate hunks.
