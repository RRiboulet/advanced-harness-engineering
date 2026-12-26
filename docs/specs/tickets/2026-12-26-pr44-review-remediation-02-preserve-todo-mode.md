---
id: "pr44-02"
status: done
blocked-by: []
---

# pr44-02: Keep private todos private during atomic replacement

**Parent:** [Remediate the five PR #44 review findings](../2026-12-26-pr44-review-remediation.md)
**Requirements:** R2
**Blocked by:** None
**Status:** done

## What to build

Create the sibling stage restrictively before writing any content. For an existing regular todo, preserve its POSIX read/write/execute bits before the final file sync and rename. Never grant broader access while staging.

## Scope

- `.pi/extensions/todos.ts`: `writeTodoFile` and its failure path.
- `.pi/extensions/subagent/test/todos-tool.test.ts`: real tool updates in an isolated POSIX child with umask `022` and a temporary todo directory.

## Exclusions

No new defaults for newly created todos, ACL or ownership migration, lock changes or event format changes. Do not change the test runner's umask.

## Acceptance criteria

- [ ] For a `0600` todo, observe the creation mode before writing, inspect the populated stage at `setBeforeTodoRename`, then inspect the live replacement. No group or other access is granted at any point.
- [ ] Repeat with `0640`. Each replacement keeps the exact original mode, contains the new body and publishes exactly one `orchestrator:todo-changed` event after rename.
- [ ] Inject failures reading the existing mode and applying it to the stage. Each fails before replacement, preserves the original bytes and mode and publishes no success event.

## Validation

First show the private file or its stage becomes `0644` on `29a4ca3` under umask `022`. After the fix run on POSIX from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/todos-tool.test.ts
```
