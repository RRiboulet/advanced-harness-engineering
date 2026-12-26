---
id: "pr44-04"
status: done
blocked-by: []
---

# pr44-04: Restore the same baseline from either clean turn

**Parent:** [Remediate the five PR #44 review findings](../2026-12-26-pr44-review-remediation.md)
**Requirements:** R4
**Blocked by:** None
**Status:** done

## What to build

Associate distinct clean turn entry IDs with their shared checkpoint. Retain the original association and remove all associated IDs on eviction or ring clear. Do not create another commit, checkpoint ID or ring slot for a duplicate.

## Scope

- `.pi/extensions/git-checkpoint.ts`: `turn_start`, checkpoint ring lookup and lifecycle, and `session_before_fork`.
- `.pi/extensions/subagent/test/git-checkpoint.test.ts`: real capture and restore through extension handlers in a temporary Git repository.

## Exclusions

No checkpoint persistence, public API changes, new capture statuses or change to the 20-entry cap. Preserve `/undo`, manual checkpoint messages and dirty-tree restoration.

## Acceptance criteria

- [ ] Start clean turns at leaf IDs A and B. Observe one creation and one duplicate, a single commit-tree baseline, one checkpoint ID and one ring entry.
- [ ] Edit a tracked file before each fork. Both A and B offer restore; accepting returns the same clean bytes and declining keeps the edit.
- [ ] Create 20 newer distinct checkpoints. Neither A nor B can retrieve the evicted baseline. In a separate case, reset the session with a fresh pair still retained and verify both associations disappear without eviction.

## Validation

Show on `29a4ca3` that forking at B skips the restore prompt. After the fix run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/git-checkpoint.test.ts
```
