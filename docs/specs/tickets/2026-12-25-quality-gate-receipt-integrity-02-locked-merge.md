---
id: "receipt-02"
status: done
blocked-by: []
---

# receipt-02: Merge concurrent receipt writes under one lock

**Parent:** [Keep quality-gate receipts from dropping evidence or ignoring the environment](../2026-12-25-quality-gate-receipt-integrity.md)
**Requirements:** R1
**Blocked by:** None
**Status:** done

## What to build

Distinct successful checks on the same tree must all remain after concurrent writers finish. Re-read and merge under an exclusive lock, then atomically replace `<gitDir>/quality-gate-receipts.json`. The lock file is `<gitDir>/quality-gate-receipts.lock` and contains the holder pid. Hold it only around the read-merge-replace, and release it on both success and handled write errors.

The same check on the same tree and command identity still replaces its own receipt. A failed check writes nothing and must not delete another check's receipt. Keep the 64-receipt cap. A sibling receipt that appears after this process loaded its in-memory list may cause a redundant rerun; it must not cause a false hit.

## Scope

- `tools/quality-gate.mjs` `recordReceipt` / receipt replace path and the pid lock file.
- `tools/quality-gate.test.mjs` concurrent distinct checks, same-check replacement, and a passing check racing a failing different check.

## Exclusions

No dead-pid steal and no 2-second give-up (receipt-04). No corrupt-file quarantine (receipt-03); a parse failure may still be treated as empty until that ticket. No environment digest, HMAC key, or `testing.md` edit (receipt-01). No `fsync`, temp-file sweep, `flock` binary, new dependency, or cap change.

## Acceptance criteria

- [ ] In a temp repo, 16 concurrent CLI checks on one tree all exit 0 and the receipt file contains all 16 names. The test uses fewer than 64 checks.
- [ ] Running the same check twice leaves one receipt for that name and does not remove a different check.
- [ ] **Failure case:** a passing check racing a failing different check still leaves the passing check's receipt.

## Validation

Confirm the concurrent case loses names on the current runner, then from the repository root:

```sh
node --test tools/quality-gate.test.mjs
```
