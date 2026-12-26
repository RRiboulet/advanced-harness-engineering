---
id: "p1rel-05"
status: done
blocked-by: []
---

# p1rel-05: Reap owned worker descendants on interrupt, timeout, and exit

**Parent:** [Close the confirmed P1 reliability defects](../2026-12-25-p1-reliability-defects.md)
**Requirements:** R5
**Blocked by:** None
**Status:** done

## What to build

On non-Windows `defaultSpawnRpc`, the child is the process-group leader. Descendants that stay in that group are owned. A pid outside the group is unrelated.

`cancel()` keeps group `SIGTERM` plus `SIGKILL` after `terminateGraceMs` (default 500ms). `interrupt()` still sends `clear_queue` and `abort`. When abort succeeds and the worker stays alive, do not kill the worker. Signal every other member of its process group, then `SIGKILL` those members if they remain after the grace. If abort does not settle within the grace, escalate to `closeAndTerminate` and settle the run as failed. The max-turns path does that same escalation when the child ignores abort. A child that exits on its own still reaps a grandchild through the existing group cleanup.

An injected `spawnRpc` is not a process group and keeps direct `child.kill`. Tests may pass a shorter `terminateGraceMs`. Do not change the default.

## Scope

- `.pi/extensions/subagent/rpc-supervisor.ts` interrupt, max-turns, cancel, and child-exit cleanup.
- `.pi/extensions/subagent/test/rpc-supervisor-hardening.test.ts` with a real detached fixture that forks a sleeper grandchild, plus an unrelated sleeper this test spawned.

## Exclusions

No Windows job objects. Do not make an injected `spawnRpc` detached. Do not signal a pid outside the worker process group. Do not track a grandchild that called `setsid`. Do not close #18. A fake `spawnRpc` test does not satisfy the process-group cases.

## Acceptance criteria

- [ ] `cancel()` leaves the owned grandchild dead and the unrelated sleeper alive.
- [ ] `interrupt()` after a successful abort leaves the worker pid alive, the grandchild dead, and the unrelated sleeper alive.
- [ ] `interrupt()` whose abort does not settle within the grace leaves the worker dead.
- [ ] A max-turns run whose child ignores abort leaves the worker and grandchild dead after the grace and settles with `maxTurnsExceeded`.
- [ ] A child that exits while its grandchild is alive leaves that grandchild dead.
- [ ] **Failure case:** on `d7efc42`, `interrupt()` and the max-turns path only send `abort`, so the grandchild is still alive after the grace.

## Validation

Confirm the interrupt case fails on `d7efc42` for that reason, then from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/rpc-supervisor-hardening.test.ts
```
