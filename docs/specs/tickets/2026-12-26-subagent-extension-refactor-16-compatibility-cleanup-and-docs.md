---
id: "SUB-16"
status: ready
blocked-by: ["SUB-15"]
---

# SUB-16: Finish compatibility cleanup and update architecture/test documentation

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R11, R10
**Blocked by:** SUB-15
**Status:** ready

## What to build

Update the architecture and test documentation to describe the resulting subagent modules, ownership and command paths. Remove stale references to deleted modules and obsolete patch history while retaining required attribution and relevant invariants. Finish compatibility cleanup by removing migration-only internal scaffolding proven unused after test migration, while retaining the public factory, public exports and any interface whose external consumers cannot be ruled out.

Document the resulting module responsibilities, state ownership, allowed dependencies, persistence/recovery order, extension registration and test paths. For production files over 500 lines, flag each for review and document any accepted exception with its cohesive responsibility and rationale; the target is 300 lines per file (only the under-100-line entry point in R3 is a hard size failure).

Before removing compatibility scaffolding, characterize the affected boundary and confirm no remaining consumer. Keep a passing integration path, preserve required attribution/invariants and verify documentation matches the tree.

## Scope

- Relevant architecture and test documentation for the subagent extension (including `docs/harness/subagents.md`, testing references and extension documentation).
- Removal of stale module references, obsolete patch history and proven-unused migration-only internal scaffolding; retention of required attribution and relevant invariants.
- Production line-count/exception documentation and compatibility consumer review.

## Exclusions

No behavior changes, feature additions, storage migrations, RPC redesign or unrelated documentation rewrites. Do not remove the public factory/public exports or any uncertain external interface. Do not delete required attribution or relevant invariants. Do not use file size alone to justify behavior changes or hide coupling.

## Acceptance criteria

- [ ] Architecture/test documentation accurately states module responsibilities, ownership of mutable state, allowed dependencies, recovery order, extension registration and test paths.
- [ ] Stale references to deleted modules and obsolete patch history are removed; required attribution and relevant invariants remain.
- [ ] Migration-only internal scaffolding proven unused is removed, while the public factory, public exports and uncertain external interfaces are retained.
- [ ] A recursive production line-count report excluding tests is compared with documented exceptions; every production file over 500 lines has a review disposition documenting cohesive responsibility and rationale, and targets are otherwise respected.
- [ ] R1 evidence shows cleanup boundaries were characterized before removal and **Suite** case inventory/results match SUB-01, accounting for moves/additions.
- [ ] **Suite** and **Gate** pass.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
node tools/quality-gate.mjs --stage final_gate
node tools/branch-base.mjs
```

Inspect the recursive production line-count report excluding tests and compare it with the documented exceptions and compatibility inventory.
