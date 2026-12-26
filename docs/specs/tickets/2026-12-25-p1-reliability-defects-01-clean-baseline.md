---
id: "p1rel-01"
status: done
blocked-by: []
---

# p1rel-01: Record one clean-tree checkpoint baseline

**Parent:** [Close the confirmed P1 reliability defects](../2026-12-25-p1-reliability-defects.md)
**Requirements:** R1, Docs (clean-tree sentence only)
**Blocked by:** None
**Status:** done

## What to build

When the shadow tree matches `HEAD` and the latest checkpoint does not already record that tree, create a normal `CheckpointEntry` with `commit-tree` and push it. Do this on both `turn_start` and manual `/checkpoint`. A later capture of that same clean tree is `{ status: "duplicate" }` and does not create another commit. `/undo` and fork restore then return the worktree to those clean bytes.

A dirty tree still checkpoints the dirty tree. `not-git` and `no-head` still create nothing. The ring cap stays 20. The baseline stays in the in-memory ring only.

## Scope

- `.pi/extensions/git-checkpoint.ts` clean-tree path in `captureShadowSnapshot`, and the `turn_start` and `/checkpoint` handlers that push or report it.
- `.pi/extensions/subagent/test/git-checkpoint.test.ts` clean and dirty baseline cases.
- `docs/harness/extensions.md`: one sentence that a clean tree records one in-memory baseline.

## Exclusions

No capture-failure notify (p1rel-02). No change to `restoreSnapshot`'s result shape, the outside-repo refusal, or the untracked-`mv` residual. Do not persist the ring. Do not close #12. Do not notify for `not-git` or `no-head`.

## Acceptance criteria

- [ ] A clean temporary repo with an empty ring records one checkpoint. A second clean capture is a duplicate and does not append another ring entry.
- [ ] Editing a tracked file and restoring that first checkpoint returns the clean file bytes.
- [ ] A repo that was already dirty restores the dirty baseline, not `HEAD`.
- [ ] Manual `/checkpoint` on a clean empty ring reports the saved checkpoint, not `Working tree is clean — no checkpoint created.`
- [ ] **Failure case:** the new clean-baseline test fails on `d7efc42` because capture returns `{ status: "clean" }` and `/undo` has no checkpoint.

## Validation

Confirm the new case fails on `d7efc42` for that reason, then from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/git-checkpoint.test.ts
```
