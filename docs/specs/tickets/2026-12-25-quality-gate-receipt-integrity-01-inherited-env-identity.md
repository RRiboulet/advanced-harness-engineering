---
id: "receipt-01"
status: done
blocked-by: []
---

# receipt-01: Bind a passing receipt to the inherited environment

**Parent:** [Keep quality-gate receipts from dropping evidence or ignoring the environment](../2026-12-25-quality-gate-receipt-integrity.md)
**Requirements:** R2, Secrets and docs
**Blocked by:** None
**Status:** done

## What to build

A receipt matches only when the tree, check name, and command identity match, and that identity covers the environment the runner passes to the child. Fold an HMAC-SHA256 of the effective environment into the existing `commandHash` used by both the runner and `getReceiptStatus`. Effective environment is parent `process.env` with the check's declared `environment:` applied over it, keys sorted by name. Store no environment names or values.

Create the HMAC key once at `<gitDir>/quality-gate-env-key` with mode `0600` via exclusive create. Never rewrite it on a normal run, and never copy it into a receipt or log. If it is missing or unreadable, create a new one when possible; existing receipts then miss rather than hit.

## Scope

- `tools/quality-gate.mjs` command identity, key file, hit checks in `runQualityGate` and `getReceiptStatus`.
- `tools/quality-gate.test.mjs` regressions for inherited env, declared env, timeout, `--status`, and secret absence.
- `docs/harness/testing.md` cache paragraph: an unchanged tree hits only when the inherited environment is unchanged, and `--no-cache` still forces a run.

## Exclusions

No receipt-file lock, merge, quarantine, or pid-lock recovery. No login-shell profile or rc fingerprint. No allowlist of variables. No new CLI flag, receipt field, dependency, or migration of old receipts into hits. No outbound-network, checkpoint, or OS-isolation change.

## Acceptance criteria

- [ ] A required check that exits non-zero only when an inherited variable is set passes once, then misses and fails when that variable is set. `--status` and `getReceiptStatus` do not list it.
- [ ] Restoring the original environment hits and exits 0 without running the failing command. A declared `environment:` change and a timeout change still miss.
- [ ] **Failure case:** a sentinel value placed only in the parent environment does not appear in `quality-gate-receipts.json` or gate output. Losing or replacing the key file makes old receipts miss; it does not turn them into hits.

## Validation

Confirm the new cases fail on the current runner, then from the repository root:

```sh
node --test tools/quality-gate.test.mjs
```
