---
id: "retro-13"
status: ready
blocked-by: []
---

# retro-13: Verify the integrated retro implementation on a stable tree

**Parent:** [Prevent recurring Pi session failures](../2026-12-26-pi-session-retro.md)
**Requirements:** R1–R12 integration evidence
**Blocked by:** None; retro-01 through retro-12 are implemented
**Status:** ready

## Current handoff

The implementation and security corrections are on draft PR branch
`fix/pi-reliability-and-subagent-refactor`, based on `origin/dev` at
`d6ea6ca106517fd7d0fabf7b7663773eef223ec6`. The branch includes the concurrent
subagent refactor through SUB-08; SUB-09 through SUB-17 remain ready in
[the refactor spec](../2026-12-26-subagent-extension-refactor.md).

Earlier fresh gates timed out in `pi-subagent-tests` under host contention.
The security reviewer subsequently found and the branch corrected model
authorization, installer ownership, review-ledger reopening, shell attribution
and cleanup-reporting defects. Those follow-ups have focused regressions;
the combined tree has not yet produced a complete integrated gate receipt.

## Scope

Run the documented integrated verification on an uninterrupted, stable working
tree. Confirm the branch-base and diff checks. Record fresh and cached
`final_gate` outcomes with load, exact counts and any attributable failure
before changing production code. Request a delta security re-review after the
latest fixes. Keep unrelated pending documents excluded.

## Exclusions

Do not widen the refactor, alter test budgets, weaken assertions, include the
unrelated presentation or PR42/43 documents, force-push the shared remote, or
commit unrelated changes. Separate failures are diagnosed rather than waived.

## Acceptance criteria

- [ ] `node tools/branch-base.mjs` and `git diff --check` pass on the committed branch.
- [ ] A fresh `node tools/quality-gate.mjs --stage final_gate --no-cache --keep-going` completes with all required steps passing and exact counts recorded.
- [ ] A cache-enabled repeat confirms stable passing receipts for the unchanged tree.
- [ ] Any focused reruns cite the exact failure and distinguish load-sensitive failures from integrated regressions.
- [ ] Independent security re-review confirms the latest review findings are resolved.
- [ ] The next agent can resume the remaining SUB tickets or request review from the recorded evidence.

## Validation

Follow [testing.md](../../harness/testing.md) host-load guidance. Save raw gate
output outside the repository, record observations in this ticket, and attach
the receipt status to the draft PR. Mark this ticket done only after both gate
runs succeed on the same stable tree.
