---
id: "SUB-10"
status: ready
blocked-by: ["SUB-09"]
---

# SUB-10: Observe lifecycle transitions for waiters and notifications

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R7, R4
**Blocked by:** SUB-09
**Status:** ready

## What to build

Extract waiter and notification handling so both observe lifecycle transitions without mutating run status. Preserve wait results, waiter resolution ordering and existing notification suppression rules. Overlapping waiters and duplicate completion delivery must resolve the correct waiter once and obey suppression; no stale activity may wake the parent or settle a run.

Preserve observed ordering when moving awaits, especially where interrupt currently waits for the RPC result before status, announcement state, persistence and widget refresh change. Use controlled prompt responses, overlapping waiters and deterministic barriers rather than timing-sensitive repetitions.

Before moving waiter/notification behavior, characterize wait results, duplicate completion delivery, notification suppression and interrupt ordering at the existing boundary. Add controlled failure cases first, watch them fail where applicable, and keep a passing integration path.

## Scope

- Waiter registration/resolution and completion notification paths currently in `.pi/extensions/subagent/index.ts` and extracted waiter/notification modules.
- Announcement state, notification suppression records and ordering around interrupt settlement.
- Focused tests with overlapping waiters, duplicate/out-of-order completion delivery, stale activity and controlled prompt responses.

## Exclusions

No lifecycle status ownership move (SUB-09), no scheduling/plan execution changes (SUB-11), no RPC protocol split or transport redesign (SUB-12) and no presentation redesign (SUB-05). Do not change wait result shapes, notification suppression policy or interrupt ordering. Waiters/notifications must not mutate run status.

## Acceptance criteria

- [ ] Waiter and notification code observes lifecycle transitions and never mutates run status.
- [ ] Overlapping waiters receiving concurrent or duplicate completion delivery resolve the correct waiters once each, with existing notification suppression honored.
- [ ] Moving interrupt/waiter awaits preserves observed ordering for run status, announcement state, persistence and widget refresh; no extra timer or callback re-settles a wait.
- [ ] Stale activity and duplicate completions do not wake the parent, settle a run or override interruption.
- [ ] Wait completion and worker occupancy remain distinct observable answers after the extraction.
- [ ] R1 evidence shows waiter/notification behavior was characterized before extraction and **Suite** case inventory/results match SUB-01, accounting for added cases.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Run the focused overlapping-waiter, duplicate-completion, suppression and interrupt-ordering tests using controlled RPC peers/barriers and isolated session directories; inspect notification records and worker cleanup.
