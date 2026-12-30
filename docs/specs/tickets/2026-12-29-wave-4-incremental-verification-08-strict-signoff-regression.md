---
id: "wave4-08"
status: done
blocked-by: []
---

# wave4-08: Regress strict final signoff against group fingerprints

**Parent:** [Wave 4 incremental verification planning specification](../2026-12-29-wave-4-incremental-verification.md)
**Requirements:** W4-R9
**Blocked by:** None (wave4-07 and its transitive wave4 prerequisites resolved)
**Status:** done
**Conflict group:** `.pi/extensions/orchestrator/strict-controller.ts`, `candidate.ts`, `strict-verifier.ts`, `strict-readiness.ts`, `review-findings.ts`, canonical strict/review-continuity tests, `tools/quality-gate.test.mjs` (serialize edits and timed runs)

## Scope
Regress landed opt-in Wave 3 `runStrictChange` as the whole-candidate final readiness proof, distinct from per-group fingerprints: bind base, `HEAD`, staged/unstaged tracked diff, actual content/modes/symlinks of every untracked file, policy and verifier-config digest, and independent review/finding dispositions on the exact final patch. Controlled named-check verification requires bubblewrap; missing/refused isolation is `unverified`/`isolation-unavailable` and vetoes. Clean-checkout replay is mandatory; missing, malformed/non-ok, or throwing replay, candidate drift, or incomplete capture vetoes. Legacy `reviewRevision` remains continuity only. A group closure/fingerprint hit supports only a named check/group, never final signoff; any candidate change invalidates final readiness even if group closure still matches; blocking findings resolved on an earlier revision must revalidate on the final candidate; strict `ready` is not release/default approval. Separate integration, verification, and independent security review agents; serialize timed runs; canonical tests only with wrappers import-only; no rollout.

## Exclusions
No change to opt-in Wave 3 defaults, `runStrictChange` behavior, or legacy `reviewRevision`; no treating group hit as signoff, faking/claiming isolation, or accepting missing/throw/non-pass replay. No actual reuse, shadow writes, default/gate/timeout weakening, release/default promotion/rollout, supplemental merge into `final_gate`, live spend, network, or credentials; no compatibility-wrapper test logic.

## Acceptance criteria
- [x] Canonical tests show an untracked-content edit (existing and new untracked files) changes candidate/final proof while group closure stays unchanged; report separation of base, tracked diff, untracked bytes/modes/symlinks, policy, review, and replay evidence is inspected.
- [x] Missing/refused bubblewrap yields `unverified`/`isolation-unavailable` and vetoes; missing/malformed/non-ok/throw replay, drift, and incomplete capture veto; missing-isolation veto path still runs when bubblewrap-dependent cases skip with an explicit reason.
- [x] A group fingerprint/hit cannot replace final signoff, bypass independent review or mandatory verification, or bypass blocking-finding revalidation on the final revision; strict `ready` grants no release/default approval/rollout.
- [x] Supplemental `supplemental.test.mjs` runs separately and is never counted as covered by a green `final_gate`; wrappers remain import-only.

## Failure conditions
- Group fingerprint hit treated as final readiness/signoff; legacy `reviewRevision` used as whole-candidate identity; strict `ready` treated as release/default/rollout approval.
- Missing, throwing, or non-pass replay ignored; missing bubblewrap faked or claimed isolated; a finding fixed on revision A accepted for final revision B; final signoff bound to an older tree.
- Actual reuse or shadow writes; defaults/gates/timeouts weakened; rollout or live dependency introduced.

## Validation
```sh
node --test .pi/extensions/subagent/test/review-continuity.test.ts .pi/extensions/subagent/test/strict-controller.test.ts tools/quality-gate.test.mjs
node --test tools/bench/supplemental/supplemental.test.mjs
node --test --test-name-pattern="wave4-R9" .pi/extensions/subagent/test/review-continuity.test.ts .pi/extensions/subagent/test/strict-controller.test.ts
```
Manual fixture observations: record explicit skip reasons for bubblewrap-dependent cases when host isolation is unavailable and confirm the missing-isolation veto path still executes. Inspect the report for separate base/tracked/untracked/policy/review/replay evidence; confirm an untracked-content edit changes candidate/final proof while group closure stays unchanged, missing/throw replay vetoes, group hit cannot substitute for signoff, and strict readiness is not release/default approval. Offline only.

## Evidence

- **Pinned candidate:** HEAD `290a3a064dd15576d5c60ecf2a2d5897dce30dd8`, dirty tree hash `3fd18931b556d8309149b54266aa908def598d536486865052c58edd99af1e5d` (`3fd18931b556`), captured before ticket metadata reconciliation; identity before/after match. Evidence is under `/tmp/wave4-verify-20261230T093916Z`.
- **Tests/probes:** Strict/review-continuity suite passed 44/44 including `wave4-R9`: untracked-content edits change strict identity and veto readiness while group closure stays an unchanged simulated hit; candidate binds new untracked files/modes/symlinks; missing bubblewrap is `unverified`/`isolation-unavailable` and vetoed; simulated group hits cannot bypass bubblewrap or replay failure vetoes; report separates proof inputs and missing/malformed/non-pass replay; prior blocking findings require revalidation. Supplemental suite passed 13/13 separately.
- **Review/limitations:** Shadow-only disposition (`25368b4d-833a-473d-8b52-c336a7b0a33a`, `c9d2fd2c-e727-4640-829a-411c36f3cb09`); strict `ready` is not release/default/rollout approval; no reuse, cache-write, or default change. Timed lanes recorded host load (~0.5–2.0 loadavg); no wall-time comparison is claimed. No bubblewrap-dependent test skipped in this run.
