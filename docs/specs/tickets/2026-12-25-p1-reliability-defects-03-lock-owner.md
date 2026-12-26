---
id: "p1rel-03"
status: done
blocked-by: []
---

# p1rel-03: Release a todo lock only for its owner

**Parent:** [Close the confirmed P1 reliability defects](../2026-12-25-p1-reliability-defects.md)
**Requirements:** R3, Docs (lock-token header bullet only)
**Blocked by:** None
**Status:** done

## What to build

Each acquisition writes a random `token` into the lock file before the lock is held. If that write fails, remove the new lock file and return an error. The releaser unlinks only when the file still contains that token. A missing file is success. A different token is left in place.

A live pid cannot be stolen at any age. A dead pid (`ESRCH`) may be replaced immediately, with or without a UI, only if a read immediately before the unlink still shows the token that was judged dead. `EPERM` on a lock younger than 30 minutes is refused in both interactive and non-interactive mode. An older `EPERM` lock may use the existing interactive confirm, with the same token re-check. Non-interactive `EPERM` still refuses.

Old lock files with no token are not owned by this process. Reclaim them only when the pid is dead, or through the existing interactive stale confirm. Do not invent a token for them.

`session_shutdown` and a normal process `exit` release only tokens this process still holds. A hard kill has no hook. `withTodoLock` still owner-releases in `finally`.

## Scope

- `.pi/extensions/todos.ts` `LockInfo`, `acquireLock`, the releaser, stale reclaim, and shutdown or `exit` release. A `__test__` export is allowed if the tool surface cannot stage a token swap.
- `.pi/extensions/subagent/test/todos-tool.test.ts`
- Vendored header: one new local-patch bullet for the owner token only, numbered after the patches already present. Do not describe atomic replace.

## Exclusions

No atomic todo write, torn-JSON reader change, or `readOpenTodos` change (p1rel-04). Do not close #14. Do not steal a live pid.

## Acceptance criteria

- [ ] Session B cannot release or acquire session A's lock while A's pid is alive. After A's token is replaced on disk, A's releaser does not remove the replacement.
- [ ] A lock whose pid is not running is acquired without a confirm, and the new token differs. A lock rewritten after the dead-pid decision and before the unlink is not removed.
- [ ] An `EPERM` lock younger than 30 minutes is refused in interactive and non-interactive mode.
- [ ] `session_shutdown` removes only the token this process wrote.
- [ ] **Failure case:** on `d7efc42`, a releaser unlinks the path even after another session has replaced the lock file.

## Validation

Confirm the new owner-release case fails on `d7efc42` for that reason, then from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/todos-tool.test.ts
```
