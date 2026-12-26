---
id: "pr44-06"
status: done
blocked-by: []
---

# pr44-06: Prove recovery after a real todo writer dies

**Parent:** [Remediate the five PR #44 review findings](../2026-12-26-pr44-review-remediation.md)
**Requirements:** R6
**Blocked by:** None
**Status:** done

## What to build

Exercise a hard kill after the staged file has been synced and closed but before rename. Keep the existing in-process exception test separate: stack unwinding is not evidence of process death.

## Scope

- `.pi/extensions/subagent/test/todos-tool.test.ts`: isolated POSIX writer child, parent assertions and a fresh writer in a temporary todo directory.
- Use the existing `setBeforeTodoRename` seam and real todo tool. Observe child events over IPC and run the orchestrator gate suite for regression coverage.

## Exclusions

Coverage only. No production changes, new public test hooks, stage cleanup requirement, competing-reclaimer scenario (pr44-01) or new replacement-mode assertions after retry (pr44-02).

## Acceptance criteria

- [ ] Save all original bytes of a `0600` todo with body `kept`. At the seam the child reports the stage path over IPC and blocks. Confirm the stage exists and does not end in `.md`.
- [ ] Send `SIGKILL` only to that child and wait for confirmed signal exit. Bound all waits and reap the child even if an assertion fails.
- [ ] Before retry, the live bytes and mode are unchanged, no `orchestrator:todo-changed` success event was observed, and `list` returns only the original todo.
- [ ] A fresh writer reclaims the dead owner's lock and updates the todo without manual cleanup.

## Validation

Record the signal exit and pre-retry observations on POSIX. This test may already pass on `29a4ca3`; do not manufacture a failure. Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/todos-tool.test.ts .pi/extensions/subagent/test/orchestrator-gate.test.ts
```
