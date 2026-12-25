---
id: "shell-auth-04"
status: ready
blocked-by: []
---

# shell-auth-04: Fail closed when a loaded policy file disappears

**Parent:** [Close four shell authorization scope holes](../2026-12-24-shell-authorization-scope.md)
**Requirements:** R3
**Blocked by:** None
**Status:** ready

## What to build

A policy file this loader has never seen present still loads as an empty rule set with no failure. If the loader has observed that path as present and a later reload finds it missing or unreadable, record a policy-file failure and keep capability execution closed until a valid file loads again. Restoring a valid file clears that failure. A process that never observed the file cannot tell deletion from "never created."

## Scope

- `.pi/extensions/orchestrator/policy-files.ts` load and reload signatures for the repo, global, and session files this loader owns.
- `.pi/extensions/subagent/test/uce-03-policy-precedence.test.ts`

## Exclusions

Shell deletion detection belongs to `shell-auth-03`. No git identity, credential-dump, or locked-skill changes. Do not fail closed on the first sight of a missing file. Do not treat the uncommitted working tree as the baseline or as done.

## Acceptance criteria

- [ ] A fresh session with no policy file still allows ordinary bash such as `npm test`.
- [ ] After the loader has observed a present policy file, deleting it and evaluating another capability fails closed.
- [ ] **Failure case:** writing a valid file back and reloading allows ordinary execution again. An unreadable file stays fail-closed. A new process that never saw the file present does not fail closed merely because the file is absent.

## Validation

From the repository root, confirm a deleted previously present file currently reloads as empty rules on `HEAD`, then:

```sh
node --test --test-concurrency=2 --test-timeout=60000 \
  .pi/extensions/subagent/test/uce-03-policy-precedence.test.ts
```
