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
