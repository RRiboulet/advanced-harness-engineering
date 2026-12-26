---
id: "pr44-07"
status: done
blocked-by: []
---

# pr44-07: Protect a shared todo across Linux network namespaces

**Parent:** [Remediate PR #44 review findings](../2026-12-26-pr44-review-remediation.md)
**Requirements:** R7
**Blocked by:** None
**Status:** done

## What to build

Serialize cooperating writers on the same local Linux filesystem even when their network namespaces differ. The current abstract Unix socket is namespace-local. Protect stale validation and removal, publication, mutation and owner release across namespaces. Fail before changing the lock or todo if coordination cannot be established.

## Scope

- `.pi/extensions/todos.ts`: per-todo guard and lock lifecycle. Keep token-bearing lock compatibility, PID checks, `EPERM` policy and crash recovery.
- `.pi/extensions/subagent/test/todos-tool.test.ts` and `todos-child.ts`: two real processes with shared PID visibility and a temporary store. Use bounded IPC barriers and reap only fixture children.

## Exclusions

No distributed locking, cross-PID-namespace liveness guarantees, host networking changes or privilege grants. Do not change the public tool interface or serialize unrelated todo IDs behind a global lock.

## Acceptance criteria

- [x] Record distinct `/proc/<pid>/ns/net` identities and identical device/inode values for the shared directory. Seed a dead token and force contention around the old comparison/unlink window.
- [x] While one writer holds the lock, the other cannot displace its token, enter the mutation or emit success. A different todo ID can progress. After release and retry, both successful appends appear exactly once.
- [x] Kill the paused holder in a separate run. A fresh writer recovers without manual cleanup. A coordination failure leaves the existing token and todo bytes unchanged.
- [x] Existing same-namespace, alias, owner-release and dead-pid tests still pass.

## Validation

On a Linux runner permitted to create a private network namespace, demonstrate the overlapping reclaim on `c5bdb9b`, then run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/todos-tool.test.ts
```

Record namespace identities and results. If the runner cannot create distinct network namespaces, report this acceptance check as blocked. A same-namespace substitute is not a pass.

**Validation result:** `/usr/bin/unshare --user --net -- readlink /proc/self/ns/net` succeeded (`net:[4026532810]`). The child-reported identities were reclaimer `net:[4026532810]` vs contender/fresh `net:[4026532949]`, with shared directory device/inode `2049:364097`. On `c5bdb9b` the cross-namespace reclaim test failed deterministically with the contender reaching `beforeRename`. With the Linux hidden guard file plus `/usr/bin/flock -n` fix, `node --test --test-concurrency=8 .pi/extensions/subagent/test/todos-tool.test.ts` passed 41/41 (0 skipped, 0 failed), including same-namespace, alias, owner-release, dead-pid and SIGKILL recovery tests. Parent owns integration and the full gate.
