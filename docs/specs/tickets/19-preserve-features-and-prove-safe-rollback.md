---
id: "sanitize-19"
status: blocked
blocked-by: ["sanitize-18"]
---

# 19: Preserve candidate features and prove safe rollback

**Parent:** [Public repository sanitization](../2026-12-21-public-repository-sanitization.md)
**Covers:** **R2**, **R3**
**Blocked by:** sanitize-18
**Status:** blocked

## Scope
- In the protected rehearsal candidate, preserve the approved `main`/`dev` baselines' distinct features and unrelated work. Map every intentional removal in an owner-approved, redacted mapping.
- Review diffs, range-diffs and conflict resolutions; run existing tests. Consolidate isolated evidence that restoration/rollback is safe and never republishes protected refs or objects.

## Exclusions
Sanitization is not feature development. Do not silently discard work during conflict resolution, accidentally merge branches, publish sensitive mappings, or perform a production rollback.

## Acceptance criteria
- [ ] Approved baselines retain their distinct features and unrelated edits, every intentional removal is mapped, and the existing tests pass.
- [ ] Diff/range-diff review explains every hunk, and isolated rollback evidence demonstrates restoration without re-exposing sensitive or contaminated refs, objects, history or metadata; verified clean unchanged blobs/trees may retain their OIDs.
- [ ] **Failure case:** dropped hunks, accidental branch merging, feature regressions, unexplained diffs or unsafe rollback evidence stop for owner review.

## Validation
In the protected rehearsal, run:

```sh
git diff <approved-baseline> <candidate>
git range-diff <before-range> <after-range>
node tools/quality-gate.mjs --stage final_gate --keep-going
```

Manually inspect conflict resolutions and the isolated rollback record; publish counts only.

## Safety boundary
Keep candidate and rollback evidence isolated and protected. Independent test or rehearsal success does not authorize production action.
