---
id: "pr44-08"
status: done
blocked-by: []
---

# pr44-08: Prevent startup GC from deleting or exposing a concurrent update

**Parent:** [Remediate PR #44 review findings](../2026-12-26-pr44-review-remediation.md)
**Requirements:** R8
**Blocked by:** None
**Status:** done

## What to build

Use the writer's per-todo exclusion for startup garbage collection (GC). Under that lock, reread the record and recheck closed status and expiry before unlinking. Skip busy or unverifiable candidates without prompting or disrupting startup. Distinguish intentional creation from replacement so a vanished replacement fails instead of publishing private bytes with new-file permissions.

## Scope

- `.pi/extensions/todos.ts`: `session_start`, `garbageCollectTodos`, mutation callers and the `writeTodoFile` mode decision.
- `.pi/extensions/subagent/test/todos-tool.test.ts`: real startup and tool handlers, controlled barriers, temporary POSIX store with GC enabled and umask `022`. Reuse `todos-child.ts` if needed.

## Exclusions

Do not alter GC settings, cutoff semantics, intentional creation modes, todo format or `orchestrator:todo-changed`. Use the existing lock abstraction; changing its coordination primitive belongs to pr44-07. No general defense against arbitrary external path swaps.

## Acceptance criteria

- [x] Pause a reopen/update after reading a closed, expired `0600` todo but before mode lookup. Another session's GC skips the held candidate without a prompt. The writer keeps private stage and live permissions, emits one success event and leaves an open todo that later GC preserves.
- [x] Pause GC after discovery, reopen the candidate, then resume GC. Its locked eligibility check preserves the reopened file. Unverifiable candidates do not abort startup.
- [x] When GC deletes first, the update fails without recreation. Separately remove a replacement between the writer's read and mode lookup: no permissive stage containing the body, no new live file and no success event.
- [x] GC still collects an uncontended expired closed record. A genuine create still respects the umask.

## Validation

Demonstrate the stale GC decision and missing-target mode fallback on `c5bdb9b`. Run from the repository root after the fix:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/todos-tool.test.ts .pi/extensions/subagent/test/orchestrator-gate.test.ts
```

**Validation result:** Added deterministic barrier tests for both GC/writer orderings, busy and unverifiable GC skips, missing and nonregular replacement targets, GC collection with settings/cutoff, and umask-based creation. Focused run passed 157/157 (0 failed, 0 skipped), including Linux network-namespace identities `net:[4026532810]` vs `net:[4026532949]` on directory `2049:364097`. Parent owns integration and the full gate.
