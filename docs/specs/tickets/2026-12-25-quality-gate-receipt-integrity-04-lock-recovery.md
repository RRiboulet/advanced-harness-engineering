---
id: "receipt-04"
status: done
blocked-by: ["receipt-02"]
---

# receipt-04: Recover a dead receipt lock and refuse a live one

**Parent:** [Keep quality-gate receipts from dropping evidence or ignoring the environment](../2026-12-25-quality-gate-receipt-integrity.md)
**Requirements:** R4
**Blocked by:** receipt-02
**Status:** done

## What to build

The lock file from receipt-02 contains the holder pid. If that pid is not running, the next writer takes the lock and can record a receipt. If the pid is running, wait up to 2 seconds. If it is still held, warn and do not write. Never write without the lock. A skipped write does not change the check's pass or fail result.

## Scope

- `tools/quality-gate.mjs` lock acquisition around the receipt-02 critical section.
- `tools/quality-gate.test.mjs` dead-pid and live-holder cases.

## Exclusions

No corrupt-file quarantine (receipt-03). No environment identity change. Do not steal a lock whose pid is still alive. Do not add `flock` or another dependency. Pid reuse during the wait is an accepted residual risk; skipping the write is the safe outcome.

## Acceptance criteria

- [ ] A lock file containing a pid that is not running is stolen, and the check records a receipt.
- [ ] A lock file containing the pid of a process that stays alive longer than 2 seconds yields a warning, no receipt write, and an unchanged receipt file. The check's own exit code is unchanged.
- [ ] **Failure case:** the writer does not replace the receipt file while that live pid still holds the lock.

## Validation

From the repository root, after receipt-02:

```sh
node --test tools/quality-gate.test.mjs
```
