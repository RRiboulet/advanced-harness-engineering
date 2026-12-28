---
id: "pr42-01"
status: done
blocked-by: []
---

# pr42-01: Skip an omitted path whose ancestor is a file

**Parent:** [Remediate PR #42 and PR #43 review blockers](../2026-12-25-pr42-pr43-review-remediation.md)
**Requirements:** R1, R1 regression, Comments (restoreSnapshot only)
**Blocked by:** None
**Status:** done

## What to build

`restoreSnapshot` treats `ENOTDIR` from `lstat` as absence, the same as `ENOENT`. Do not delete anything for that path, do not fail the restore, and continue with the remaining omitted tracked paths. Return `ok: true` when every omitted path was removed or already absent, including absent because an ancestor is a file. This applies whether checkout ran or was skipped for an empty checkpoint tree.

Do not delete the untracked file that now occupies a former directory path. A path that resolves outside the repo stays a hard error, refused before this skip. `EACCES` and other `lstat` or unlink failures stay hard errors and still stop the loop.

Add one short comment on `restoreSnapshot`: `ENOTDIR` is absence, not a failed restore.

## Scope

- Worktree `.worktrees/fix/checkpoint-restore-deletions` on `fix/checkpoint-restore-deletions` at `41a3b1b`. Do not recreate it.
- `.pi/extensions/git-checkpoint.ts`: the `lstat` catch in `restoreSnapshot`, plus the comment.
- `.pi/extensions/subagent/test/git-checkpoint.test.ts`: two real `captureShadowSnapshot` / `restoreSnapshot` cases on a temporary git repo.

## Exclusions

No NAT64 or `web-search.ts` change (pr43-01). No transactional rollback of a checkout that already succeeded. No deletion of an untracked ancestor to reach a child. No change to checkout-before-delete, `--full-tree` listings, the empty-tree checkout skip, or the outside-repo refusal. Do not retitle the stale test at `git-checkpoint.test.ts:316` unless a hunk already touches it. Do not merge, push, close #11, or add the parent spec to this branch.

## Acceptance criteria

- [ ] After committing `dir/child.txt` and `z.txt`, deleting both, capturing, then recreating `z.txt` and replacing `dir/` with a regular file, restore returns `ok: true`, `z.txt` is gone, and the untracked file at `dir` keeps its bytes.
- [ ] When the capture itself stored `dir` as a file and omitted `a.txt`, restore returns `ok: true`, `a.txt` is gone, and `dir` has the captured file contents.
- [ ] **Failure case:** on `41a3b1b`, before the fix, the new test fails with `ENOTDIR` and a surviving later omitted file. An invalid sha still deletes nothing. A post-checkpoint untracked file in an unrelated path is still kept.
- [ ] The `restoreSnapshot` comment states that `ENOTDIR` is absence, not a failed restore.

## Validation

Confirm the new cases fail on `41a3b1b` for the reason above, then from the PR #42 worktree:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/git-checkpoint.test.ts
```

The existing suite must still pass, including invalid sha, failed checkout, untracked preservation, and restore from a subdirectory.
