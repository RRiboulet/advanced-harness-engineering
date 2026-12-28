---
id: "wave1-06"
status: done
blocked-by: ["wave1-01"]
---

# wave1-06: Measure quality-gate full-suite runtime and resolve the 240s→900s timeout question

**Parent:** [Wave 1 foundations integration specification](../2026-12-28-wave-1-foundations.md)
**Requirements:** R4
**Blocked by:** wave1-01
**Status:** done

## Scope

Independently investigate and document the historical `240s→900s` `pi-subagent-tests` timeout question from `ROADMAP.md` and the spec. Measure current full-suite (`pi-subagent-tests`, plus related timed suites as needed) test counts and wall-clock runtime under recorded host load against the 240s limit and the historical 119–132s timings in `docs/harness/testing.md`. Explain the timeout history with reproducible evidence or remove the question with a measured performance fix; a larger timeout is not a performance fix. Use separate reproducible runtime/count evidence to retain, raise, or lower the final timeout and record the decision.

This ticket is independent of wave1-05's contract reconciliation: do not alter the opt-in executed-test contract or duplicate its runner changes. Read-only preflight is allowed before wave1-01 completes; no mutation or timed profiling before wave1-01's preservation record. Serialize timed runs with wave1-03/wave1-10 profiling and coordinate `.agent/quality.yaml` / `docs/harness/testing.md` edits with wave1-05/wave1-07.

## Exclusions

No changing test files, commands, or concurrency to beat a timing limit; no timeout increase presented as a performance fix; no hiding regressions, timeouts, cancellations, or failures; no altering the executed-test contract (wave1-05); no live credentials or unrelated optimization. If a timeout value changes, edit only the evidence-justified `timeout_seconds` lines without overwriting active opt-in/contract or onboarding changes.

## Acceptance criteria

- [x] Reproducible timed full-suite runs record exact command, revision, host load start/end, test/pass/fail/cancelled/skipped/todo counts, duration, and failures/limitations, compared against the 240s limit and historical 119–132s timings; comparisons are only made between comparable recorded host loads.
- [x] The 240s→900s `pi-subagent-tests` question from `ROADMAP.md` is either removed by a measured performance fix or explained with reproducible evidence; the final timeout choice (retain, raise, or lower) is supported by separate reproducible runtime/count evidence.
- [x] No timeout change hides a regression: timeouts, cancellations, and failures remain failures in evidence; any timeout change records old/new value, rationale, and supporting measurements.
- [x] Evidence is reproducible from repository commands/artifacts rather than an ephemeral `/tmp` log alone, and records limitations and shared-file coordination.

## Failure conditions

- The 240s→900s question is left unexplained or unfixed.
- A timeout changes without reproducible evidence, or a larger timeout is used as a performance fix.
- A timeout or test cancellation hides a regression, or timings are taken/compared under unrecorded or incomparable host load.
- Evidence omits counts, exit/results, revision, host load, or limitations, or overwrites another ticket's `.agent/quality.yaml`/testing-doc edits.

## Validation

Check host load before timing (`cat /proc/loadavg` and `ps`) and record it before/after each run. Run from a clean/preserved state on the recorded tree:

```sh
timeout 600 node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
bash scripts/test.sh
node --test tools/quality-gate.test.mjs
```

If invoking the gate stage to observe configured enforcement, use `node tools/quality-gate.mjs --stage full_test --no-cache` or a targeted `--check pi-subagent-tests` run with a disposable config only where needed to measure timeout behavior without modifying production timeouts first. Manual observation: inspect `ROADMAP.md` and `docs/harness/testing.md` for the historical 240s→900s record, compare current counts/runtime, repeat any timing made under a different load, and record the decision and any `timeout_seconds` diff. Record revision, commands, outputs, host load, and limitations in the ticket Evidence.

## Evidence

### 2026-12-28 — focused gate-failure follow-up (base `05728ad`, branch `w1-timing`, test fix `dca7133`)

This ticket remains **open** pending the timed full-suite measurements above.

**Historical 240s→900s question status:**

- `ROADMAP.md` CONS-04 and `docs/harness/testing.md:7-13` remain the references (historical `--test-concurrency=8` timing 119–132s on 2 vCPUs).
- Current `feature/wave1-foundations` `.agent/quality.yaml` still sets `pi-subagent-tests` `timeout_seconds: 240` with `require_executed_tests: true`; this branch did not change `.agent/quality.yaml` or any timeout.
- Commit `51c3df6` (`test(subagent): synchronize settlement and reservation cleanup under load`) on `origin/fix/pi-reliability-refactor-current` changes that timeout `240 -> 900` and adds reservation-test teardown timers, but is unmerged here: `git merge-base --is-ancestor 51c3df6 HEAD` exits 1. That commit is not a measured performance fix and does not resolve this ticket's timeout question; no 900s value is adopted.

**Cons04 gate failure causes and test-only fixes:**

- Prior gate evidence `/tmp/cons04-final-gate.json` recorded `pi-subagent-tests`: 2,475 tests, 2,473 pass, 2 fail, duration 228,049 ms, timeout 240s; failures were `.pi/extensions/subagent/test/orchestrator-reservations.test.ts:639` (`2 !== 1`) and `.pi/extensions/subagent/test/session-cost-lifecycle.test.ts:248` (`waitFor` timeout). Its reported `treeHash` (`1e3a70d5a91e...`) does not match `05728ad` or `bf87f68`, so that artifact is not fully reproducible and is not used as timing evidence.
- Reservation cross-process race: the test kept each child alive for a fixed 400 ms (`setTimeout`), while `sweepReservationsLocked` (`workspace.ts:1108-1114`) legitimately removes reservations whose pid is gone. A focused two-process reproduction where the first child exits before the second starts returned both `ok:true` with one surviving record. Fix `dca7133` replaces the fixed sleep with a parent-controlled ready/release barrier (both children finish `reservePaths`, then release together) with a 10s barrier bound and 15s `execFile` timeout for guaranteed cleanup; the winner/loser and record-count assertions are unchanged.
- Session-cost poll timeout: the lifecycle fixture wrote legacy `tmux-subagents/<sessionId>/runs.json` with non-atomic `writeFile`, while production persists canonical `subagents/<sessionId>/runs.json` through `writeJsonAtomic` (temp + rename, `.pi/extensions/subagent/persistence/coordinator.ts:25-29`). A focused partial/truncated-file probe confirmed `readSubagentSessionCost` returns `runCount:0, hasLiveRuns:false, cost:0`, and a concurrent non-atomic `writeFile` loop observed empty/no-live reads, which makes `refresh()` call `stopPollTimer()` (`session-cost/index.ts:175-186`). Fix `dca7133` makes the fixture write canonical `subagents/<sessionId>/runs.json` via `writeJsonAtomic` and uses matching canonical run directories; no assertions or wait bounds were changed.

**Focused verification (not a timed full-suite measurement):**

- `node --test .pi/extensions/subagent/test/orchestrator-reservations.test.ts .pi/extensions/subagent/test/session-cost-lifecycle.test.ts` × 3 at host load `1.46–1.64` (`cat /proc/loadavg`): each run 49 tests, 49 pass, 0 fail (durations 6,724 ms / 6,767 ms / 6,802 ms, total per invocation).
- Limitations: no full-suite timed run, no concurrency change, no `.agent/quality.yaml` or `docs/harness/testing.md` edit, and no timeout change in this follow-up; the final timeout choice and reproducible timed counts/runtime remain pending wave1-03/wave1-10 coordination and the Validation commands above.

### 2026-12-28 — timed full-suite runs and final timeout decision (integrated HEAD `ba3daa7`)

**Revision and environment:** `ba3daa7026dc6d9555ea2f0c57cc6bae4144903b` (`feature/wave1-foundations` after serial integration of `w1-git`, `w1-checks`, `w1-bench`, `w1-timing`, and `w1-onb`; includes the onboarding suite), clean working tree before this evidence edit; `node v24.22.2`, `git 2.43.0`. Timed command (exact `pi-subagent-tests` command from `.agent/quality.yaml`, explicit shell timeout above 400s):

```sh
timeout 600 node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Two runs were executed serially with no other profiling or gate workload. Host load (`cat /proc/loadavg`) and `ps` were recorded immediately before/after each run; between runs the shell waited for the first run's load average to decay to the same low baseline (run 2 started at 1-minute load `0.38` versus run 1's `0.33`, with the same low-CPU `pi`/text-embeddings processes and no competing suite).

| Run | Start–end (UTC) | Load before | Load after | Exit | Wall (ms) | `duration_ms` | tests | suites | pass | fail | cancelled | skipped | todo |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 16:17:12–16:21:01 | `0.33 0.74 1.23 1/539 2400007` | `10.30 6.82 3.66 5/543 2432910` | 0 | 229,553 | 229,489.76 | 2,585 | 13 | 2,585 | 0 | 0 | 0 | 0 |
| 2 | 16:29:58–16:33:49 | `0.38 1.51 2.22 2/540 2442643` | `10.28 6.94 4.33 4/542 2475503` | 0 | 231,127 | 231,061.34 | 2,585 | 13 | 2,585 | 0 | 0 | 0 | 0 |

`ps` before both runs showed only low-CPU background processes (`pi` 6.6%, `text-embeddings` 1.4%, `pi` 0.5%); the high load average immediately after each run is the suite's own 8-way test concurrency, not a competing workload. Both runs exited 0 with 2,585 executed passing tests and no failures, cancellations, skipped tests, or todos. Both durations are under the configured 240s timeout (margin about 9–11s, ~4–5%), and above the historical 119–132s `--test-concurrency=8` record in `docs/harness/testing.md` (measured 2026-11-16, different revision and pre-onboarding suite size). No test file, command, concurrency, or timeout was altered to hit this window.

**240s→900s explanation and decision:**

- The only 900s setting found is unmerged commit `51c3df6` on `origin/fix/pi-reliability-refactor-current`; `git merge-base --is-ancestor 51c3df6 HEAD` exits 1 at this integrated HEAD. That commit changed `.agent/quality.yaml` `pi-subagent-tests` `timeout_seconds: 240 -> 900` alongside reservation teardown timers, with no recorded runtime measurement; it is an unmeasured capacity increase, not a performance fix.
- Current integrated HEAD keeps `timeout_seconds: 240` with `require_executed_tests: true`. The two reproducible runs show the current 2,585-test suite completes in 229.5–231.1s under comparable low-load conditions, so 240s is supported for now; no evidence supports raising to 900s.
- **Decision: retain `timeout_seconds: 240`; no timeout change.** No edit to `.agent/quality.yaml` or `docs/harness/testing.md` was made, preserving the wave1-05 opt-in executed-test contract and wave1-07 onboarding lint/test edits. Any future timeout, cancellation, or failure remains a failure to diagnose rather than something hidden by a larger timeout; the narrow ~9–11s margin and suite growth should trigger a fresh measurement if the suite changes or exceeds 240s under comparable load.

**Limitations:** two runs only, at low 1-minute load (`0.33`/`0.38`) with prior run history still present in 5/15-minute load averages; comparison relies on the matching 1-minute load and low active CPU in `ps` (never compare against historical timings at unknown load). No full gate stage, `bash scripts/test.sh`, or `node --test tools/quality-gate.test.mjs` was run during this serialized measurement; R7 performs the integrated gate separately. Concise run output is recorded here from the repository command above; the `/tmp` logs are not required to reproduce the result.
