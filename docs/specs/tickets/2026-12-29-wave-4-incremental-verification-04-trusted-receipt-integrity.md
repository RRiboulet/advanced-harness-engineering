---
id: "wave4-04"
status: done
blocked-by: []
---

# wave4-04: Trusted storage and authenticated receipt integrity before reuse

**Parent:** [Wave 4 incremental verification specification](../2026-12-29-wave-4-incremental-verification.md)
**Requirements:** W4-R5
**Blocked by:** None
**Status:** done
**Conflict group:** `tools/quality-gate.mjs`, `tools/quality-gate.test.mjs`, receipt/storage fixtures (serialize with all gate lanes; no overlapping timed runs)

## Scope
Define and verify the trusted local storage and receipt-integrity boundary required before any per-group reuse. Actual cache writes or reuse require cumulative verified W4-R5 trusted receipt integrity and W4-R6 sanitized environment isolation/security closure AND a separate explicit approval recorded outside this ticket and specification; dependency order, ticket completion, or Wave 3 strict evidence is not that approval. Storage must be a separately protected trusted location that untrusted or candidate-controlled writers cannot populate; candidate-writeable `<gitDir>` and the landed Wave 3 strict evidence store are neither sufficient nor reuse approval. Receipts are authenticated/keyed; tampered, forged, foreign, corrupted, symlink-replaced, legacy, or incomplete entries fail closed as misses and are quarantined/reported without trusting content. Keys and secrets never appear in receipts, logs, or evidence; writes are atomic and bounded. All investigation uses isolated synthetic fixtures (temporary trusted/untrusted directories) only; shadow runs write no reusable cache and no candidate `<gitDir>` env-key, receipt, lock, or quarantine bytes. This ticket performs no actual writes or reuse.

## Exclusions
No actual writes, reuse, cache enablement, or any user-facing setting; no treating ticket completion, dependency sequencing, Wave 3 strict evidence, or the opt-in strict profile as security closure or reuse approval; no testing outside isolated synthetic/temporary fixtures; no weakening gates, timeouts, or defaults; no network, live credentials, or paid inference; no test logic in compatibility wrappers; no commits or implementation claims.

## Acceptance criteria
- [x] Trusted local storage is distinct from candidate-writeable `<gitDir>` and from the Wave 3 strict evidence store; actual writes and reuse stay disabled unless cumulative W4-R5 receipt integrity and W4-R6 sanitized isolation/security closure are verified AND a separate explicit approval is recorded (not a development dependency, ticket completion, or Wave 3 evidence).
- [x] Authenticated/keyed receipts reject tampered, forged, foreign, corrupt, symlink-replaced, legacy, and incomplete entries as misses; rejected entries are quarantined/reported without trusting their content.
- [x] Concurrent writers are serialized and writes are atomic and bounded; storage path, permissions, receipts, logs, and evidence contain no keys, credentials, or secret environment values.
- [x] Shadow mode leaves reusable cache empty and leaves absent or preseeded candidate `<gitDir>` env-key/receipt/lock/quarantine bytes unchanged.
- [x] All verification uses isolated synthetic temporary fixtures only; no actual cache writes, reuse, or production/candidate writes occur.

## Failure conditions
- Candidate-writeable repository or git directory is accepted as trusted storage; Wave 3 strict evidence, ticket completion, dependency order, or a development dependency is treated as security closure or reuse approval; actual writes/reuse occur without cumulative W4-R5 + W4-R6 verification and separate explicit approval.
- A forged, copied, corrupt, symlinked, legacy, or incomplete receipt is accepted as a hit or read as proof; R6 sanitized isolation/security closure is omitted.
- Secrets/keys leak into receipts, logs, or evidence, or non-atomic/unbounded writes lose concurrent updates.
- Shadow populates reusable cache, writes candidate gitDir bytes, or relies on `--no-cache` as write-free; verification touches non-synthetic/real repos or performs actual writes/reuse.

## Validation
```sh
node --test tools/quality-gate.test.mjs
node --test tools/run-subagent-tests.test.mjs
```
Concrete isolated synthetic fixtures only: in temporary trusted and untrusted directories (untrusted directory under a temporary candidate repo), preseed forged, tampered, corrupt, symlinked, legacy, and incomplete receipts with two concurrent writers; observe each bad entry reported/quarantined as a miss, no secrets in receipt/log bytes, and shadow runs preserving absent or preseeded candidate `.git` bytes with empty reusable cache. Assert actual writes/reuse remain disabled without both cumulative W4-R5 + W4-R6 security closure and separate explicit approval; no fixture touches a real repository.

## Evidence

- **Pinned candidate:** HEAD `290a3a064dd15576d5c60ecf2a2d5897dce30dd8`, dirty tree hash `3fd18931b556d8309149b54266aa908def598d536486865052c58edd99af1e5d` (`3fd18931b556`), captured before ticket metadata reconciliation; identity before/after match. Evidence is under `/tmp/wave4-verify-20261230T093916Z`.
- **Tests/probes:** Shadow/integrity suites passed 100/100, covering same-uid untrusted storage, protected key files, tampered/forged/foreign/corrupt/symlink/legacy/incomplete receipt rejection, serialized atomic bounded concurrent writers with private temporary storage, write-free absent/preseeded candidate gitDir bytes, and symlink sentinels. Targeted probes exited 0 with `failures: []`; absent and preseeded fixture gitDir snapshots stayed byte-identical with empty reusable cache and reuse disabled.
- **Review/limitations:** Shadow-only disposition (`25368b4d-833a-473d-8b52-c336a7b0a33a`, `c9d2fd2c-e727-4640-829a-411c36f3cb09`); no reuse, cache-write, rollout, or default-promotion approval. The separate actual uncached `final_gate` lane wrote legacy candidate `.git` receipt bytes (`quality-gate-receipts.json` SHA `c78e…` → `0e8e…`, mode `0600` → `0664`); this is recorded as a legacy gate write and is neither shadow write-free proof nor new reuse.
