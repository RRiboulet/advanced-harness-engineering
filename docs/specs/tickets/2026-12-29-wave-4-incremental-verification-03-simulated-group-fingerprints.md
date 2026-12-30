---
id: "wave4-03"
status: done
blocked-by: []
---

# wave4-03: Deterministic per-group fingerprints with simulated shadow hits

**Parent:** [Wave 4 incremental verification specification](../2026-12-29-wave-4-incremental-verification.md)
**Requirements:** W4-R4
**Blocked by:** None (wave4-02 resolved)
**Status:** done
**Conflict group:** `tools/run-subagent-tests.mjs`, `tools/run-subagent-tests.test.mjs`, `tools/quality-gate.test.mjs`, group/fingerprint integration

## Scope
Derive deterministic per-group identities from the existing launcher plan (current 8 allowlisted compatibility groups plus isolated unlisted/stateful files) without a new user-facing setting; wrappers stay import-only. Build each group closure fingerprint from group files, shared module graph across old and new graphs (using wave4-02 closure), configs, fixtures, negative dependencies, command, timeout, working directory, declared and fixture-sanitized effective environment digest, fixture runtime/tool/dependency versions, fixture sanitizer/policy version, and isolation/statefulness plan. Use synthetic fixture security inputs for environment, versions, policy, and isolation; do not implement or claim W4-R5/R6 security closure. Before security closure and separate approval, a provably unchanged group may emit only a simulated shadow hit across an unrelated README/docs or unrelated-module edit, clearly labeled proposed and never cached or fresh; the uncached full gate still executes the group exactly once in exact order with invariant exit/counts. Incomplete/unprovable closure never reuses; a group hit is named-check evidence only, never final readiness proof.

## Exclusions
No actual reuse, cache writes, trusted storage, receipt authentication, sanitizer/isolation implementation, whole-tree group key, group-name-only identity, stateful batching, wrapper test logic, defaults, or network/live spend.

## Acceptance criteria
- [x] Existing 8 groups plus isolated unlisted/stateful files derive deterministic identities; stateful/integration files remain isolated and wrappers stay import-only.
- [x] Fingerprints include old/new shared graph, configs/fixtures/negative deps, command/timeout/cwd, declared and fixture-sanitized environment, fixture runtime/tool/dependency versions, fixture sanitizer/policy version, and isolation plan.
- [x] Simulated hit appears across an unrelated README/edit when closure is proven and disappears on shared-module, runtime/tool/dependency-version, sanitized-environment, policy, or isolation-plan changes; full gate still executes each group once with unchanged order/set/exit/counts while reuse is disabled.

## Failure conditions
- Whole-tree hash or group name is used as identity; shared graph, configs/fixtures, negative deps, versions, sanitized environment, policy, or isolation plan is omitted; stateful files are batched; wrapper contains test logic.
- Unrelated edits force a miss without proof; unprovable closure reuses; simulated hit is counted cached/fresh, skips execution, or is treated as reuse authorization; group hit is treated as final signoff.

## Validation
```sh
node --test --test-name-pattern="wave4-r4" tools/run-subagent-tests.test.mjs tools/quality-gate.test.mjs
```
Observe fixture group plans: unchanged group yields a labeled simulated hit across README edit; each shared-module/runtime/tool/dependency/env/policy/isolation change yields a miss; generated entries remain fail-closed exactly-once, isolated files stay isolated, wrappers import-only, and full execution order/set/exit/counts are unchanged.

## Evidence

- **Pinned candidate:** HEAD `290a3a064dd15576d5c60ecf2a2d5897dce30dd8`, dirty tree hash `3fd18931b556d8309149b54266aa908def598d536486865052c58edd99af1e5d` (`3fd18931b556`), captured before ticket metadata reconciliation; identity before/after match. Evidence is under `/tmp/wave4-verify-20261230T093916Z`.
- **Tests/probes:** Shadow suites passed 100/100, including `wave4-r4` deterministic 8-group plan with isolated stateful files, simulated shadow hits across README and unrelated-module edits, misses on shared-module/old-new edge/config/fixture/negative-dependency/version/environment/policy/isolation/execution changes, incomplete-closure unknown fallback without reuse, and import-only compatibility wrappers.
- **Review/limitations:** Shadow-only disposition (`25368b4d-833a-473d-8b52-c336a7b0a33a`, `c9d2fd2c-e727-4640-829a-411c36f3cb09`); simulated hits are proposals only and authorize no reuse, cache write, rollout, or default change.
