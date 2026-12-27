---
id: "SUB-09"
status: ready
blocked-by: ["SUB-07", "SUB-08"]
---

# SUB-09: Centralize lifecycle ownership and track worker occupancy

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R7
**Blocked by:** SUB-07, SUB-08
**Status:** ready

## What to build

Introduce one lifecycle service that validates transitions and exclusively owns run-status mutation. The registry tracks run identity; the worker owner owns live worker handles and transcript occupancy. Expose separate answers for wait completion and worker occupancy so callers cannot confuse an interrupted wait result with a free worker slot.

Interrupting a live run must return the interrupted result to a wait while the worker still occupies its slot and its transcript remains unavailable to a second process. A rejected prompt must not mark the run running. A successful steering prompt reuses the same worker. Waiters and notifications observe transitions without mutating run status; their dedicated extraction follows in SUB-10.

Before moving lifecycle code out of the factory closure, characterize transitions, interrupt settlement order and ownership answers on the current code. Add tests with controlled prompt responses and overlapping observations, watch new failure cases fail first where applicable, and keep a passing integration path.

## Scope

- Run-status lifecycle transitions currently in `.pi/extensions/subagent/index.ts`, lifecycle service extraction and `status.ts` display classification boundary (display classification remains separate).
- Run registry identity tracking and worker owner tracking of live handles and transcript occupancy.
- Prompt/steering start, rejection and interrupt settlement paths, plus focused lifecycle/worker tests.

## Exclusions

No waiter/notification extraction or notification suppression rewrite (SUB-10). No scheduling/concurrency queue logic (SUB-11), RPC transport/protocol split (SUB-12), persistence format changes (SUB-08) or presentation changes (SUB-05). Do not let waiters, notifications, status classification or presentation mutate run status. Do not change prompt/steering semantics or cleanup policy.

## Acceptance criteria

- [ ] One lifecycle service validates transitions and is the only owner of run-status mutation; the registry tracks run identity and the worker owner separately tracks live handles and transcript occupancy.
- [ ] Separate observable answers report wait completion and worker occupancy.
- [ ] After interrupting a live run, the wait returns the interrupted result while the worker still occupies its slot and a second process cannot open its transcript.
- [ ] A rejected prompt does not mark the run running; a successful steering prompt reuses the same worker.
- [ ] `status.ts` remains a display classifier and no waiter/notification path mutates run status.
- [ ] R1 evidence shows lifecycle/interrupt behavior was characterized before extraction and **Suite** case inventory/results match SUB-01, accounting for added cases.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Run focused lifecycle/interrupt/steering tests with controlled prompt responses, checking worker occupancy and transcript access using isolated session directories and test-owned cleanup.
