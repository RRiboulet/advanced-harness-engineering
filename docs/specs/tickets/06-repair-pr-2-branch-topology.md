---
id: "06"
status: done
blocked-by: []
---

# 06: Repair the PR #2 branch topology without losing feature work

**Parent:** [Amended Brave web-tool specification](../2026-12-20-brave-web-tool-fixes.md)
**Blocked by:** None
**Status:** done

## Completed work
Covers **R6**, amendment item **6**. The authorized remediation rebase was completed and verified earlier at `97a5d2a`.

## Verification record
- Head `97a5d2a` has a tree identical to `1851f62`.
- Manual `range-diff` inspection accounted for all 8/8 pre-rebase feature patches, with no lost or unexpected hunks.
- `node tools/branch-base.mjs` exited 0 with `correct`; the resulting lineage contains only the intended PR #2 and remediation commits.
- This spec-only ticket update performs no fetch, rebase, push, or other git mutation.

## Exclusions
Do not edit the checker or its tests to hide classification, use `--no-verify`, drop a feature hunk to resolve a conflict, or treat a successful rebase alone as proof. If PR #2 has already merged, record that fact instead of rebasing it. This ticket does not implement R7–R9.

## Acceptance criteria
- [x] The remediation branch started clean with all local docs preserved, and the existing PR #2 feature patches were rebased onto freshly fetched `origin/dev` without foreign `dev` or merge commits.
- [x] `node tools/branch-base.mjs` exited 0 with `correct`; `git log --oneline origin/dev..HEAD` contained only the intended PR #2 and remediation lineage.
- [x] Manual `range-diff` inspection accounted for every pre-rebase feature hunk (8/8) and identified only the intended remediation changes.
- [x] **Failure-case review:** no repeated `dev` merge, dropped hunk, foreign history, or checker bypass remained in the verified result.

## Validation
Verified earlier at `97a5d2a`: identical tree to `1851f62`, 8/8 manual `range-diff` accounting, and `node tools/branch-base.mjs` reporting `correct`. This spec-only update runs no fetch or rebase and authorizes no push. Any future head change requires repeating the branch tests/checker and manual range-diff/log review before relying on this record.
