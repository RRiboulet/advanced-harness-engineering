---
id: "wave4-05"
status: done
blocked-by: []
---

# wave4-05: Sanitized environment isolation with hashed effective environment

**Parent:** [Wave 4 incremental verification specification](../2026-12-29-wave-4-incremental-verification.md)
**Requirements:** W4-R6
**Blocked by:** None
**Status:** done
**Conflict group:** `tools/quality-gate.mjs`, `tools/quality-gate.test.mjs` environment/execution paths (serialize with all gate lanes; no overlapping timed runs)

## Scope
Build and verify clean, controlled check/group execution environments. Execution receives an explicit allowlist plus declared check variables, an isolated temporary home/temp directory, controlled ports/sockets and fixtures, and no ambient credentials or unrelated variables. `NODE_TEST_CONTEXT` remains removed. The post-sanitization effective environment is hashed with a local key and included in check/group fingerprints so effective-environment changes invalidate proof without storing secret values; sanitizer/policy version is part of identity. Cross-group or shared mutable state is prevented or declared in the isolation plan, and missing/refused isolation fails closed. All work is offline with canonical suites and isolated fixtures; reuse/cache writes remain disabled and defaults unchanged.

## Exclusions
No spreading `process.env` unchanged or calling that isolation; no claiming hashing is sanitization; no general reuse approval or change to the Wave 3 bubblewrap requirement; no logging secret values; no network, credentials, or live spend; no default/config/timeout/gate weakening; no test logic in compatibility wrappers.

## Acceptance criteria
- [x] Checks execute with an allowlisted plus declared environment, isolated per-execution temporary home/temp/ports/sockets/fixtures, and no ambient credentials or unrelated variables; `NODE_TEST_CONTEXT` is removed.
- [x] Sanitizer/policy version and local-key hash of the effective sanitized environment enter check/group identity; effective-environment changes invalidate proof without storing secret values.
- [x] Cross-group/shared mutable state is prevented or declared in the isolation plan, and a mid-run tree mutation prevents reuse of pre-mutation proof.
- [x] Missing or refused isolation is never reported as isolated and fails closed/vetoes; no isolation claim exceeds what is implemented.

## Failure conditions
- `process.env` is spread unchanged and called isolation, ambient variables are ignored or unhashed, or hashing is treated as sanitization.
- Declared/effective environment or sanitizer version is omitted from identity, or secrets are logged/stored.
- Shared home/temp/ports/fixtures allow cross-test influence; missing isolation is claimed sandboxed; mid-run tree mutation leaves pre-mutation proof reusable.

## Validation
```sh
node --test tools/quality-gate.test.mjs
node --test tools/quality-gate.test.mjs tools/run-subagent-tests.test.mjs
```
Concrete fixture observations: an injected ambient credential is neither forwarded to execution nor present in output/receipts/logs; changing a declared variable or sanitizer version changes the fingerprint; repeated executions get distinct temp/home paths and isolated ports; missing-isolation fixtures report not isolated and fail closed; a mid-run mutation invalidates proof.

## Evidence

- **Pinned candidate:** HEAD `290a3a064dd15576d5c60ecf2a2d5897dce30dd8`, dirty tree hash `3fd18931b556d8309149b54266aa908def598d536486865052c58edd99af1e5d` (`3fd18931b556`), captured before ticket metadata reconciliation; identity before/after match. Evidence is under `/tmp/wave4-verify-20261230T093916Z`.
- **Tests/probes:** Shadow suites passed 100/100, including all seven `wave4-r6` tests: ambient env sanitized and not forwarded or reported, keyed effective-environment digest invalidates identity, distinct per-execution home/temp/fixture/socket dirs and ports, missing isolation veto/fail-closed, mid-run tree mutation invalidation, isolation-path override rejection, and fixed safe `PATH` not overridable.
- **Review/limitations:** Shadow-only disposition (`25368b4d-833a-473d-8b52-c336a7b0a33a`, `c9d2fd2c-e727-4640-829a-411c36f3cb09`); no general sandbox claim, network/live spend, reuse, cache-write, rollout, or default-promotion approval.
