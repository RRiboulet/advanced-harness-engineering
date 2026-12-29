---
id: "wave2-01"
status: done
blocked-by: []
---

# wave2-01: Monitor quality-gate runtime headroom without raising the timeout

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R1
**Blocked by:** None
**Status:** done
**Conflict group:** quality-gate timing/config (serialize with wave2-15)

## Scope
Track reproducible full-suite test count, runtime, and margin against the retained 240s `pi-subagent-tests` timeout under recorded host load, keeping `CONS-04` Done and `require_executed_tests` intact. Document growth or the proposed >216s observation trigger (proposal only, not an accepted commitment) and follow the CONS-04 measured-fix procedure before any action.

## Exclusions
No reopening or weakening `CONS-04`; no timeout increase (such as 900s) as a fix without fresh reproducible evidence; no treating timeout/cancellation as pass; no test/concurrency changes to beat a limit; no live credentials; no executed-test/quality-gate contract changes.

## Acceptance criteria
- [x] Evidence records revision, host load, commands, counts, duration, failures, limitations, and margin against the 229.5–235.6s record; `.agent/quality.yaml` keeps `pi-subagent-tests` at 240s with `require_executed_tests`.
- [x] Any suite growth or proposed >216s observation trigger is documented as observation-only pending acceptance; no timeout, cancellation, or regression is hidden.

## Failure conditions
- Reopening/weakening `CONS-04`, raising the timeout as an unmeasured fix, treating a timeout/cancellation as pass, or comparing unrecorded/incomparable host loads.

## Validation
```sh
cat /proc/loadavg
node tools/quality-gate.mjs --list
node tools/quality-gate.mjs --check pi-subagent-tests --no-cache --json
```
Manual: inspect `.agent/quality.yaml`; compare counts/pass/fail/cancelled/skipped/duration/load against the recorded evidence; optionally run `timeout 600 node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts` at recorded load.

## Evidence
### Revision, commands, host load, and results

- **Recorded revision:** `e3cad7e293fbfbd5a91a6adad78bc06ecf4ed7ad` on `feature/wave2-adaptive`, clean working tree before and after the timed run (`git status --short` = 0 lines). `node tools/branch-base.mjs` exited `0`: `feature/wave2-adaptive descends from origin/dev (315be72) and carries 38 commits of its own`. No production, test, quality-gate, timeout, concurrency, or other ticket file was changed; this evidence/status edit is docs-only after the tested revision.
- **Environment and host load:** Linux `7.0.0-1016-oracle` (2 vCPUs), Node `v24.22.2`. Immediately before timing `cat /proc/loadavg` returned `0.71 0.84 0.90 1/565 2793761`; `ps -eo pid,pcpu,comm --sort=-pcpu` showed only low-CPU background processes (`pi` 10.6%/9.7%/5.7%, `text-embeddings` 1.4%, no competing suite). Immediately after the suite, load was `10.94 7.13 3.52 3/552 2827010` (the suite's own 8-way concurrency). The timed run was serialized with no other measurement.
- **`--list` and config inspection:** `node tools/quality-gate.mjs --list` exited `0` and showed `pi-subagent-tests (240s)` in `full_test`/`final_gate` (plus unchanged `self-test (240s)`, `worker-startup-smoke (180s)`, lint/tools at 300s). `.agent/quality.yaml` retains the exact command `node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts`, `timeout_seconds: 240`, and `require_executed_tests: true`.
- **Timed gate command:** `timeout 550 node tools/quality-gate.mjs --check pi-subagent-tests --no-cache --json` ran `2026-12-28T18:36:59Z`–`18:40:59Z` and exited `0`; the timeout-550 wrapper did not expire (`summary.wrapperExpired=false`, `wrapper.expired=false`, `wrapper.elapsedMs=239848`), so the standalone fallback command was not needed. Wall elapsed measured outside the gate was `239,914 ms`; the `pi-subagent-tests` result `durationMs` was `239,796 ms` against `timeoutSeconds: 240`.
- **JSON result:** `ok=true`, `treeHash=3055e225a69244f12d1e7d4d4f8ad31d2c4887f3a9c53248143f1ecbae8b6738` (`3055e225a692`), step `status=passed`, `execution=executed`, `outcome=pass`, `exitCode=0`, `requireExecutedTests=true`, `countsStatus=complete`, `executedTests=2602`. Counts: **tests 2,602, pass 2,602, fail 0, cancelled 0, skipped 0, todo 0, suites 13**. No timeout, cancellation, failure, or skipped/todo count is hidden. Gate limitation: `outputTruncated=true`, `stdoutTruncated=true`, `diagnosticsComplete=false`, `truncatedSteps=["pi-subagent-tests"]`, so captured stdout diagnostics were truncated even though the parsed counts are complete and the check passed.

### Runtime margin and growth against the record

| Evidence | Tests | `pi-subagent-tests` duration | Margin under 240s | Notes |
|---|---:|---:|---:|---|
| [wave1-06](2026-12-28-wave-1-foundations-06-measure-quality-gate-timeout.md) | 2,585 | 229.553–231.127s | ~8.9–10.4s (~3.7–4.4%) | Two low-load runs (`0.33`/`0.38` 1-min pre-load) |
| [wave1-10](2026-12-28-wave-1-foundations-10-verify-same-head-integration.md) | 2,585 | 235.574s | ~4.426s (~1.8%) | Integrated gate at `83f29db`, pre-load `0.93` |
| This wave2-01 run | 2,602 | 239.796s | **0.204s (0.085%)** | Clean `e3cad7e`, pre-load `0.71`; 99.915% of timeout |

- Suite size grew **+17 tests** (2,585 → 2,602, ~0.66%) and duration is **+4.222s** slower than wave1-10's 235.574s and roughly **+8.7–10.2s** slower than wave1-06's 229.5–231.1s. Pre-run 1-minute load was comparable and low in all three records (`0.71` versus `0.33`/`0.38`/`0.93`), but the background `pi` CPU mix was somewhat higher here; comparisons are therefore directional and only use recorded low pre-loads, never unrecorded loads.
- **Observation trigger:** the spec's proposed observation trigger to investigate when `pi-subagent-tests` exceeds 90% of its 240s timeout (`>216s`) is now **exceeded** by this run (239.796s; 99.915%). This remains an observation-only proposal, not an accepted commitment and not a reason to change the timeout here. Any future action must follow the CONS-04 measured-fix procedure with fresh reproducible evidence before touching timeout, tests, or concurrency.
- **CONS-04 status:** remains Done; no reopening or weakening, no timeout increase (such as 900s), no test/concurrency changes, and no executed-test/quality-gate contract changes.

### Limitations

- Single timed run only; no repeated confirmation run was taken in this monitoring ticket.
- `pi-subagent-tests` JSON diagnostics were truncated by the gate capture cap (`diagnosticsComplete=false`), though counts were parsed as complete (`countsStatus=complete`).
- Only the `pi-subagent-tests` check was run; no full `final_gate`, no other full-suite checks, no live credentials/network, and no competing measurement.
- The narrow 0.204s / 0.085% margin is load-sensitive on the shared 2-vCPU host; it is recorded as observation, not as a performance fix or an accepted trigger decision.
