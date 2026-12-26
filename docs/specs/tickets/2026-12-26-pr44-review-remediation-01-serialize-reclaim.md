---
id: "pr44-01"
status: done
blocked-by: []
---

# pr44-01: Protect a live todo lock from competing reclaimers

**Parent:** [Remediate the five PR #44 review findings](../2026-12-26-pr44-review-remediation.md)
**Requirements:** R1
**Blocked by:** None
**Status:** done

## What to build

Coordinate stale-lock recovery across processes so a decision about a dead token cannot remove or displace its successor. Preserve mutual exclusion through acquisition, release and recovery. Another token read, an in-process mutex or moving an unchecked lock aside cannot guarantee that.

## Scope

- `.pi/extensions/todos.ts`: stale reclamation, acquisition and owner release.
- `.pi/extensions/subagent/test/todos-tool.test.ts`: independent processes using a temporary todo directory, bounded IPC barriers and cleanup of test children only.

## Exclusions

No todo format or public API change. Preserve token compatibility. Do not change file permissions (pr44-02) or substitute a writer crash for the reclaimer crash.

## Acceptance criteria

- [ ] Start two contenders for the same dead token. Pause one after the old final comparison, not just at `setBeforeStaleUnlink` before the reread. If coordination now starts earlier, prove the competitor cannot cross that boundary. Use barriers, not sleeps.
- [ ] Hold the winner inside a real mutation. The loser neither changes the live token nor enters the mutation. After release, retry and verify both successful appends survive exactly once.
- [ ] Kill a paused reclaimer while it holds any recovery guard. A fresh contender recovers without manual cleanup. A failed reclaim cannot leave a permanent guard either.
- [ ] Only the owner can release. Live pids remain protected regardless of age; dead pids are reclaimable immediately. Keep refusal for young or non-interactive `EPERM` and confirmation for old interactive `EPERM`.

## Validation

Show on `29a4ca3` that a delayed unlink can remove a successor's live lock. Record the forced interleaving and rerun after the fix from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/todos-tool.test.ts
```
