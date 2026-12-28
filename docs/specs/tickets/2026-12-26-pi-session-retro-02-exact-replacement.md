---
id: "retro-02"
status: done
blocked-by: []
---

# retro-02: Replace the exact installer destination

**Parent:** [Prevent recurring Pi session failures](../2026-12-26-pi-session-retro.md)
**Requirements:** R2
**Blocked by:** None
**Status:** done

## Scope

Make publication and recovery in `scripts/install.sh` target the intended name, including when a second writer changes it. Cover both paths in `scripts/test.sh`.

## Exclusions

Do not change copy staging or promise a transaction across multiple skills.

## Acceptance criteria

- [x] If a directory appears at the destination during publication, never treat a move inside that directory as success.
- [x] Leave the unexpected entry intact, retain the previous installation at its original or reported recovery path, and exit nonzero.
- [x] Apply exact-target semantics to skill copies, links, rollback and instruction publication.

## Validation

1. Show the prior failure or a minimal broken fixture before accepting the guardrail.
2. Interpose a destination change immediately before publication and again during rollback. Check status, previous bytes, recovery location, absence of nested stages and successful normal refresh.
3. Remove the fault and record the passing result. Run `bash scripts/test.sh` in a disposable checkout with isolated home and destinations.

## Evidence

- Red before the fix: added `scripts/test.sh` cases that replace an existing destination during copy staging, create a foreign destination where none existed, and replace the destination inside the aside move. `bash scripts/test.sh` in a disposable checkout failed at `FAIL: a destination replaced before the aside operation exited 0`; the old code moved the foreign directory aside, published the stage, and deleted it.
- Fixed `scripts/install.sh` by capturing the destination entry identity (including metadata preserved across rename) or absence before staging, verifying it before moving the destination aside, and verifying the displaced aside entry before deleting or restoring it. A destination change during the aside move restores the unexpected entry instead of deleting it, and link, copy, rollback and instruction publication all share that check.
- Green focused: added regression cases 64–67 for replaced/appearing destinations, aside-move replacement, and instruction destination replacement; all 76 installer tests passed in a disposable checkout with isolated home and destinations (`bash scripts/test.sh`, 76 passed, 0 failed).
- Follow-up security review: instruction destination objects are now opened and verified before marker validation, rendered through the verified object and checked again for publication; a stale validation cannot accept replacement content. Four deterministic substitution regressions were added and the installer suite passes all 80 tests. No full gate claimed by this ticket.
