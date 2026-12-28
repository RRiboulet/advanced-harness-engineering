---
id: "wave1-06"
status: ready
blocked-by: ["wave1-01"]
---

# wave1-06: Measure quality-gate full-suite runtime and resolve the 240s→900s timeout question

**Parent:** [Wave 1 foundations integration specification](../2026-12-28-wave-1-foundations.md)
**Requirements:** R4
**Blocked by:** wave1-01
**Status:** ready

## Scope

Independently investigate and document the historical `240s→900s` `pi-subagent-tests` timeout question from `ROADMAP.md` and the spec. Measure current full-suite (`pi-subagent-tests`, plus related timed suites as needed) test counts and wall-clock runtime under recorded host load against the 240s limit and the historical 119–132s timings in `docs/harness/testing.md`. Explain the timeout history with reproducible evidence or remove the question with a measured performance fix; a larger timeout is not a performance fix. Use separate reproducible runtime/count evidence to retain, raise, or lower the final timeout and record the decision.

This ticket is independent of wave1-05's contract reconciliation: do not alter the opt-in executed-test contract or duplicate its runner changes. Read-only preflight is allowed before wave1-01 completes; no mutation or timed profiling before wave1-01's preservation record. Serialize timed runs with wave1-03/wave1-10 profiling and coordinate `.agent/quality.yaml` / `docs/harness/testing.md` edits with wave1-05/wave1-07.

## Exclusions

No changing test files, commands, or concurrency to beat a timing limit; no timeout increase presented as a performance fix; no hiding regressions, timeouts, cancellations, or failures; no altering the executed-test contract (wave1-05); no live credentials or unrelated optimization. If a timeout value changes, edit only the evidence-justified `timeout_seconds` lines without overwriting active opt-in/contract or onboarding changes.

## Acceptance criteria

- [ ] Reproducible timed full-suite runs record exact command, revision, host load start/end, test/pass/fail/cancelled/skipped/todo counts, duration, and failures/limitations, compared against the 240s limit and historical 119–132s timings; comparisons are only made between comparable recorded host loads.
- [ ] The 240s→900s `pi-subagent-tests` question from `ROADMAP.md` is either removed by a measured performance fix or explained with reproducible evidence; the final timeout choice (retain, raise, or lower) is supported by separate reproducible runtime/count evidence.
- [ ] No timeout change hides a regression: timeouts, cancellations, and failures remain failures in evidence; any timeout change records old/new value, rationale, and supporting measurements.
- [ ] Evidence is reproducible from repository commands/artifacts rather than an ephemeral `/tmp` log alone, and records limitations and shared-file coordination.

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
