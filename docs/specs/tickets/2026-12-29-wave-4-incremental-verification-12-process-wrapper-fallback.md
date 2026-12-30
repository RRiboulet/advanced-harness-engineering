---
id: "wave4-12"
status: done
blocked-by: []
---

# wave4-12: Require full fallback for unmodeled process wrappers

**Parent:** [Wave 4 review findings](../2026-12-29-wave-4-incremental-verification.md#review-findings--regression-requirements-for-w4-r3-and-w4-r5)
**Requirements:** W4-F2, W4-R3, W4-R8
**Blocked by:** None
**Status:** done
**Conflict group:** `tools/shadow-impact.mjs`, `tools/shadow-impact.test.mjs` (serialize edits with wave4-11; no dependency on landing order)

## Scope
Extend wave4-02’s graph-to-report path. Reproduce the false simulated hits on a README-only edit with a reachable `execa` call. Use source-only temporary Git fixtures; compare against `node:child_process`.

## Exclusions
No package downloads, invocation of fixture processes, comment scanner redesign or storage changes. No skips, reuse, shadow writes, default changes or compatibility-wrapper test logic.

## Acceptance criteria
- [x] Direct, aliased and locally re-exported `execa` calls in either snapshot, including an old-only wrapper, trigger `fallback.required=true` like the built-in control.
- [x] Affected groups report `unknown`, zero simulated hits and a sanitized child-process or unmodeled-input reason. Uncertain external behavior cannot establish process absence.
- [x] A proven process-free control still permits simulated hits for unrelated edits. Compare reasons, statuses and counts, not just exit codes.

## Failure conditions
A missed input produces an unexplained simulated hit, or shadow planning changes actual execution.

## Validation
```sh
node --test tools/shadow-impact.test.mjs tools/shadow-closure.test.mjs tools/shadow-mutations.test.mjs
```
Record failing and corrected fixture outcomes with candidate identity for wave4-10. Keep verification offline.

## Evidence

- **Pinned candidate:** HEAD `290a3a064dd15576d5c60ecf2a2d5897dce30dd8`, dirty tree hash `3fd18931b556d8309149b54266aa908def598d536486865052c58edd99af1e5d` (`3fd18931b556`), captured before ticket metadata reconciliation; identity before/after match. Evidence is under `/tmp/wave4-verify-20261230T093916Z`.
- **Tests/probes:** Shadow suites passed 100/100 including `wave4-f2` direct/aliased/re-exported and old-only `execa` wrappers forcing fallback, built-in `node:child_process` control, and process-free control allowing simulated hits. Targeted spawn probes exited 0 with `failures: []`: direct, aliased, and old-only `execa` all returned `fallback.required: true`, target `full-uncached-gate`, both groups `unknown`, zero simulated hits, and sanitized reasons (`unmodeled-external-import`, `incomplete-graph`, `unmodeled-input`); `node:child_process` control matched; process-free control allowed 2 simulated hits.
- **Review/limitations:** Shadow-only disposition (`25368b4d-833a-473d-8b52-c336a7b0a33a`, `c9d2fd2c-e727-4640-829a-411c36f3cb09`); source-only temporary fixtures, no package downloads or fixture process invocation, no reuse/cache write, and no shadow-driven change to actual execution.
