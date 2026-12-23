---
id: "pr8-08"
status: blocked
blocked-by: ["pr8-07"]
---

# pr8-08: Keep policy revisions monotonic across reconstruction

**Parent:** [Remediate PR #8 review blockers](../2026-12-23-pr8-review-remediation.md)
**Requirements:** R5
**Phase:** 2
**Blocked by:** pr8-07 (Phase 1 checkpoint)
**Status:** blocked

## What to build
Preserve a monotonic policy revision across same-session policy loader reconstruction/reload so existing workers do not see a version roll backward. A stale worker must continue failing closed and recover through the next valid policy update or explicit reconnect epoch.

## Scope / Owned files
- `.pi/extensions/orchestrator/policy.ts` policy session version lifecycle
- `.pi/extensions/orchestrator/policy-files.ts` only if loader reconstruction owns the counter
- `.pi/extensions/orchestrator/worker-policy-sync.ts` only if synchronization metadata needs adjustment
- Focused tests: `uce-05-live-policy-and-rejection-suppression.test.ts`, `worker-context-bootstrap.test.ts`

## Exclusions
Do not relax `worker-policy-stale` or let workers use stale authority. Do not add a new policy store or version authority.

## Acceptance criteria
- [ ] Advance policy from 1 to 2, reconstruct the parent session, and synchronize an existing worker; the parent revision stays greater than 2 and no stale authority is used.
- [ ] A worker behind current policy fails closed with `worker-policy-stale` and unblocks after a valid update or explicit reconnect without unrelated state changes.
- [ ] Repeated reconstruction/sync retries do not regress versions or create duplicate deltas.

## Validation
Run from the repository root after pr8-07:

```sh
node --test \
  .pi/extensions/subagent/test/uce-05-live-policy-and-rejection-suppression.test.ts \
  .pi/extensions/subagent/test/worker-context-bootstrap.test.ts
git diff --check
```

Shared-file note: `policy.ts` was changed by Phase 1 tickets and is also used by pr8-14; coordinate hunks.
