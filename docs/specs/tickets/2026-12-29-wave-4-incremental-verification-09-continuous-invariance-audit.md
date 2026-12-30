---
id: "wave4-09"
status: done
blocked-by: []
---

# wave4-09: Continuously audit gate invariance, defaults, and no unauthorized adoption

**Parent:** [Wave 4 incremental verification planning specification](../2026-12-29-wave-4-incremental-verification.md)
**Requirements:** W4-R10
**Blocked by:** None
**Status:** done
**Conflict group:** `.agent/quality.yaml`, gate/orchestrator defaults, policy/gate code, canonical policy/gate tests, docs/spec boundaries (read-only audit; serialize any shared-file edits and timed runs)

## Scope
Run continuous W4-R10 invariance audits alongside all wave4 slices, starting immediately without waiting for other tickets. Verify existing mandatory guarantees stay intact: authorization/permissions, user-only skill locks, worker ceilings, mandatory verification/review/security gates, `warn` honesty, executed-test contract, declared timeouts, fail-closed partial/unknown/truncated handling, whole-tree invalidation fallback, and independent blocking-finding revalidation. Incremental verification stays shadow/opt-in only; no default config, roadmap, or user-facing setting changes; no default promotion, release, or rollout; `warn` and `adaptiveGuidance: false` stay unchanged; completed P0 closures stay closed; no actual reuse or shadow writes. Planning text, ticket metadata, or partial/unexecuted evidence is not proof of implementation or completion; no implementation/completion claim is accepted without recorded pinned revision, executed proof, and required evidence. Use separate integration, verification, and independent security review agents; serialize timed runs; canonical tests only with wrappers import-only. Audit blocks any weakening, unapproved reuse, or benchmark/rollout adoption.

## Exclusions
No implementation edit in this audit ticket; no implementation or completion claims from planning, ticket status, or partial evidence; no gate/check skipping, timeout raising, worker-count change, or `.agent/quality.yaml` weakening; no approving reuse/cache writes, shadow writes, or candidate `.git` writes. No rollout, matched benchmark, live spend, network, or credentials; no reopening completed P0s; no test logic in import-only compatibility wrappers.

## Acceptance criteria
- [x] W4-R10 canonical tests and config inspection confirm all mandatory guarantees, fail-closed behaviors, declared timeouts, executed-test contract, and whole-tree fallback unchanged.
- [x] Defaults stay `mode: "warn"` and `adaptiveGuidance: false`; no default/user-facing setting, roadmap, or gate change; shadow/warn/proposal/simulated hit never treated as enforced proof.
- [x] No reuse, shadow writes, rollout, release, default promotion, unapproved benchmark, or completed-P0 reopening; findings route through independent security review and block any weakening.
- [x] No implementation or completion is claimed from planning text, ticket metadata, or partial evidence; any implementation/completion claim cites recorded pinned revision, executed commands/results, required security/review outcomes, and proof.

## Failure conditions
- Any gate/check skipped or weakened; timeout raised as a performance fix; partial/unknown/truncated counted as zero or pass; simulated hit or `warn` treated as enforced proof.
- Default, release, promotion, rollout, matched benchmark, or live spend without separate authorization; Wave 3 strict readiness treated as default/rollout approval; P0 reopened.
- Actual reuse or shadow writes, unapproved cache, or drift in `.agent/quality.yaml` or defaults.
- Implementation or completion claimed from planning text, ticket status, or partial/unexecuted evidence without recorded revision, commands, results, security/review proof, and limitations.

## Validation
```sh
node --test tools/quality-gate.test.mjs .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/authorization/worker-guardrails.test.ts .pi/extensions/subagent/test/review-continuity.test.ts .pi/extensions/subagent/test/strict-controller.test.ts
node --test tools/run-subagent-tests.test.mjs
node tools/quality-gate.mjs --list
git diff --stat && git status --short
```
Manual fixture observations: inspect `.agent/quality.yaml` (`final_gate` still omits supplemental tests; timeouts unchanged at 240s/180s; `require_executed_tests` still set) and defaults (`mode: "warn"`, `adaptiveGuidance: false`; `PI_HARNESS_ADAPTIVE` exact `"1"` opt-in only). Confirm seeded/negative fixture checks still fail closed and no shadow/reuse/default/rollout change appears in the diff. Reject any premature implementation/completion claim lacking recorded revision, executed commands/results, proof, host load, and limitations; planning or partial evidence alone fails the audit. Read-only audit; serialize timed runs; no rollout.

## Evidence

- **Pinned candidate:** HEAD `290a3a064dd15576d5c60ecf2a2d5897dce30dd8`, dirty tree hash `3fd18931b556d8309149b54266aa908def598d536486865052c58edd99af1e5d` (`3fd18931b556`), captured before ticket metadata reconciliation; identity before/after match. Evidence is under `/tmp/wave4-verify-20261230T093916Z`.
- **Tests/probes:** Shadow suites passed 100/100 including three `W4-R10` tests (quality.yaml final_gate/timeouts/executed-test/supplemental separation, default `mode: "warn"`/`adaptiveGuidance: false`, default gate writes only whole-tree receipt/env-key and no shadow/reuse cache). Policy suite passed 37/37; `.agent/quality.yaml` SHA-256 remained `619537dc5f32339c65b1b379576869743d39993129263889323d3447c9ca6437`; `node tools/branch-base.mjs` reported HEAD exactly `origin/dev` (`290a3a0`); `git diff --check` exited 0.
- **Review/limitations:** Shadow-only disposition (`25368b4d-833a-473d-8b52-c336a7b0a33a`, `c9d2fd2c-e727-4640-829a-411c36f3cb09`); no reuse, shadow writes to candidate `.git`, rollout, release, default promotion, benchmark adoption, or P0 reopening; no implementation claim is made from ticket metadata alone. Host load was recorded per lane; no rollout or reuse approval is claimed.
