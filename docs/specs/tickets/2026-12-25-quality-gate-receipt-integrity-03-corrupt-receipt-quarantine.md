---
id: "receipt-03"
status: done
blocked-by: ["receipt-02"]
---

# receipt-03: Quarantine a corrupt receipt file before replace

**Parent:** [Keep quality-gate receipts from dropping evidence or ignoring the environment](../2026-12-25-quality-gate-receipt-integrity.md)
**Requirements:** R3
**Blocked by:** receipt-02
**Status:** done

## What to build

A missing receipt file is empty history. A file that does not parse as JSON, or whose `receipts` field is not an array, is corrupt. Under the receipt-02 lock, move it to `<gitDir>/quality-gate-receipts.json.corrupt-<timestamp>` and warn on stderr before any replace. Do not rename a new file over corrupt bytes that were not preserved. Two writers must not destroy the only copy.

After a successful quarantine, that run has no usable receipts and executes the checks. A later pass writes a new receipt file and leaves the quarantine in place. Skip individual entries that lack `treeHash`, `checkName`, or `commandHash`. A well-formed file with an empty `receipts` array is not corrupt. Warning text and the quarantine filename must not contain environment names or values.

## Scope

- `tools/quality-gate.mjs` corrupt detection, quarantine, and the locked replace path introduced by receipt-02.
- `tools/quality-gate.test.mjs` truncated-file regression.

## Exclusions

No change to hit identity or the HMAC key. No dead-pid or live-holder timeout change except what is required to quarantine under the existing lock. No `fsync`. Do not delete quarantine files on a later pass.

## Acceptance criteria

- [ ] Replacing the receipt file with truncated JSON causes a warning, leaves a quarantine file whose bytes match the truncated file, and a following pass writes a new receipt file without deleting the quarantine.
- [ ] A missing receipt file does not warn as corrupt. A well-formed empty `receipts` array is not quarantined.
- [ ] **Failure case:** if the corrupt file cannot be moved aside, the runner does not replace it.

## Validation

Confirm a truncated file is overwritten on the current runner, then from the repository root:

```sh
node --test tools/quality-gate.test.mjs
```
