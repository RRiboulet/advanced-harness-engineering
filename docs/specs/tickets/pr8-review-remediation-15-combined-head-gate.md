---
id: "pr8-15"
status: blocked
blocked-by: ["pr8-08", "pr8-09", "pr8-10", "pr8-11", "pr8-12", "pr8-13", "pr8-14"]
---

# pr8-15: Verify the combined remediation head

**Parent:** [Remediate PR #8 review blockers](../2026-12-23-pr8-review-remediation.md)
**Requirements:** R21
**Phase:** 2 final gate
**Blocked by:** pr8-08, pr8-09, pr8-10, pr8-11, pr8-12, pr8-13, pr8-14
**Status:** blocked

## What to build
Run the full combined-head verification after both Phase 1 and Phase 2 have landed on `feat/uce`. Confirm every required CI check executes and passes, branch hygiene holds, and no out-of-scope changes or spec contradictions remain.

## Scope / Owned files
No production code changes are owned by this ticket. Record commands, exact head SHA, results, and any failed ownership routing in this ticket.

## Exclusions
Do not fix unrelated failures here; route them to the owning ticket. Do not skip checks, widen timeout windows to hide the interrupt race, cut the migration release, edit UCE-19/UCE-20 scope, or claim live provider/cache checks that were not run.

## Acceptance criteria
- [ ] On the exact combined `feat/uce` head SHA, every required PR check runs and passes, including `Branch base`; zero downstream checks are skipped.
- [ ] `node tools/quality-gate.mjs --stage final_gate --keep-going --no-cache`, `node tools/branch-base.mjs`, and `git diff --check` pass locally; the final head includes all 21 requirements.
- [ ] The diff contains no UCE-19 cleanup, no secrets, no modified Q requirements in the UCE parent spec, and no edits outside owned remediation files.
- [ ] The independent review result and exact head SHA are recorded on the PR; live/remote checks that were not exercised are reported as `not_run`.

## Validation
Run from the repository root after pr8-08 through pr8-14 are complete:

```sh
git rev-parse HEAD
node tools/branch-base.mjs
node --test --test-concurrency=8 \
  .pi/extensions/subagent/test/lifecycle-interrupt.test.ts
node tools/quality-gate.mjs --stage final_gate --keep-going --no-cache
git diff --check
git status --short
```

Manual observation: open PR #8 checks on the exact pushed SHA, confirm zero skipped steps, and record the independent review outcome. Do not mark R21 complete until those observations are recorded.
