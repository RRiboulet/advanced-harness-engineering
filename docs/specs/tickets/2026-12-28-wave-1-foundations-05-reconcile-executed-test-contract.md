---
id: "wave1-05"
status: done
blocked-by: ["wave1-01"]
---

# wave1-05: Reconcile the in-flight opt-in executed-test contract without overwriting active work

**Parent:** [Wave 1 foundations integration specification](../2026-12-28-wave-1-foundations.md)
**Requirements:** R4
**Blocked by:** wave1-01
**Status:** done

## Scope

Reconcile the already in-flight `require_executed_tests` implementation in `tools/quality-gate.mjs`, `tools/quality-gate.test.mjs`, `.agent/quality.yaml`, and `docs/harness/testing.md` against the bounded first-slice contract in the [2026-12-28 assessment](../../strategy/assessments/2026-12-28-everyday-engineering.md). Inspect the in-flight diff and coordinate with the worker owning those active edits first; preserve and reconcile existing work, filling only gaps against the contract. Explicitly do not duplicate or overwrite in-flight edits.

The reconciled contract is narrow and opt-in:

- per-command optional `require_executed_tests: true`; commands without the flag (including count-less lint/shell commands) keep current behavior;
- with the flag, pass only on exit 0 and a complete parsed summary with `tests > 0`, `fail == 0`, `cancelled == 0`, `executed = tests - skipped - todo - cancelled > 0`, and `pass > 0`; fail closed on unknown/partial/missing counts (never default missing counts to zero);
- positive `fail` or `cancelled` counts fail even when exit status is 0; individual skipped/todo tests are allowed only alongside passing executed tests, while empty or all-skipped suites fail;
- enforce the same contract on cached receipts: compliant cached results pass, incomplete/legacy receipts are treated as misses and re-run (or fail closed if the rerun still lacks complete counts), and `--no-cache` re-runs and re-enforces;
- contract failures are never stored as passing receipts; diagnostics report the check name, counts/status, and failed condition.

Read-only preflight is allowed before wave1-01 completes; no mutation before wave1-01's preservation record.

## Exclusions

No changes to timeout values, timeout evidence, or the 240s→900s question (wave1-06). No global/default executed-test contract, no receipt-format redesign, no change to unrelated quality-gate behavior. No reverting, overwriting, or duplicating active in-flight work; serialize shared-file edits with the active owner and with wave1-06/wave1-07 for `.agent/quality.yaml` and `docs/harness/testing.md`. No integrated final gate (wave1-10).

## Acceptance criteria

- [x] All five assessment cases are covered and observed: (1) no/unknown/partial counts fail closed even on exit 0; (2) all-skipped complete summary fails; (3) mixed suites with passing executed tests pass while skipping individual tests, and positive fail/cancelled counts fail even on exit 0; (4) cached compliant result passes, cached incomplete/legacy receipt cannot bypass (miss/rerun or fail closed), and `--no-cache` re-enforces; (5) non-opt-in/count-less commands and unrelated checks behave exactly as before.
- [x] `executed = tests - skipped - todo - cancelled` and `pass > 0` are enforced; missing counts are never defaulted; an exit-0 empty or all-skipped suite cannot pass under opt-in.
- [x] Diagnostics identify the check name, counts/status, and failed condition (including machine-readable failure detail where the runner emits JSON); contract failures are not written as passing receipts.
- [x] In-flight edits are reconciled in place rather than duplicated or overwritten; only gaps against the contract are changed, with the active worker's unrelated changes preserved.
- [x] Evidence records revision, commands, exit/results, host load, and limitations; `.agent/quality.yaml` timeout values are unchanged by this ticket.

## Failure conditions

- An exit-0 empty or all-skipped suite passes under opt-in, or an incomplete/legacy cached receipt bypasses; `--no-cache` does not re-enforce.
- Individual skipped/todo tests in an otherwise executed passing suite are rejected, or non-opt-in/count-less commands change behavior.
- In-flight work is reverted, overwritten, duplicated, or another worker's edits are clobbered.
- Timeouts/timeout decision are changed in this ticket, or required diagnostics/receipt handling are missing.

## Validation

Run from the repository root and record outputs:

```sh
node --test tools/quality-gate.test.mjs
node tools/quality-gate.mjs --list
```

Execute targeted fixture `--no-cache` runs for the five assessment cases (use a disposable/isolated fixture config and tree, or existing test fixtures, without modifying real timeouts) and record command, exit, counts/status, diagnostics, and host load. Manual observation: inspect the before/after diff to confirm active in-flight changes were preserved and only contract gaps changed; compare `.agent/quality.yaml` timeout values before/after to confirm they are untouched; verify JSON/diagnostic output names the failed condition. Record revision, exact commands, outputs, and limitations in the ticket Evidence, and note the shared-file handoff to wave1-06/wave1-07.

## Evidence

### Revision, scope, and in-flight preservation

- Validation revision: `05728ad72975b93a2576d53381953f95e7aeab69` on local branch `w1-checks` at `.worktrees/w1-checks` (created from `feature/wave1-foundations`; `dev` `315be72` is an ancestor). The active in-flight implementation from `bf87f6804e8811f90db9dc5c81243dce9c59adfc` (`feat(quality-gate): enforce opt-in executed-test contract`) was already committed on parent `feature/wave1-foundations` and fully matches the wave1-01 preserved snapshot: `git diff --quiet b1419c0 HEAD -- .agent/quality.yaml docs/harness/testing.md tools/quality-gate.mjs tools/quality-gate.test.mjs` exited `0` (identical, no clobbering/duplication). No code gaps against the contract were found during verification, so this ticket made no runtime/config edits; only this ticket's evidence/status changed.
- `.agent/quality.yaml` timeout values are unchanged by this ticket (`self-test` 240s, `pi-subagent-tests` 240s, `worker-startup-smoke` 180s; `git diff 315be72 HEAD -- .agent/quality.yaml` adds only the four `require_executed_tests: true` flags on Node test checks; no timeout lines changed).
- Shared-file handoff: `.agent/quality.yaml` and `docs/harness/testing.md` are shared with wave1-06 (timeout evidence/decision) and wave1-07 (onboarding integration); wave1-05 leaves them unchanged for those tickets, which must preserve the opt-in executed-test contract and current timeouts.

### Commands and results

```sh
cd .worktrees/w1-checks
cat /proc/loadavg
# 0.61 0.99 2.14 2/573 2260853 (before); 1.98 1.29 2.20 2/588 2275632 (after)
node --test tools/quality-gate.test.mjs
# exit 0 — tests 54, suites 0, pass 54, fail 0, cancelled 0, skipped 0, todo 0; duration_ms 28496.478886
# includes cons-04 tests for all five assessment cases (unknown/partial counts, all-skipped, mixed+positive fail/cancelled, cache/legacy/--no-cache, non-opt-in backcompat, hash invalidation, repo config opt-ins)
```

```sh
cat /proc/loadavg
# 1.70 1.36 2.15 4/583 2288167 (before); 1.70 1.36 2.15 4/583 2288247 (after)
node tools/quality-gate.mjs --list
# exit 0 — lint/full_test/final_gate steps listed; full_test: self-test(240s), pi-subagent-tests(240s), worker-startup-smoke(180s), rule-table-tests(300s), tools-tests(300s)
```

Disposable isolated fixture tree (temp dir under `/tmp`, removed afterward; equivalent reproducible assertions are the `cons-04` tests in `tools/quality-gate.test.mjs`), run with `node tools/quality-gate.mjs --check <name> --json --no-cache --cwd <fixture>` (host load `1.71 1.30 2.17 7/607 2276662` → `2.05 1.37 2.19 5/607 2277131`):

| Assessment case / fixture check | Exit | Status | Exit code | countsStatus / counts | Diagnostic `failedCondition` |
|---|---:|---|---:|---|---|
| (1) no counts: `no-count` (`true`) | 1 | failed | 0 | `unknown` / null | `countsStatus=unknown (expected complete)` |
| (1) partial counts: `partial-counts` (`tests 2`, `pass 2` only) | 1 | failed | 0 | `partial` / missing `fail,cancelled,skipped,todo` null | `countsStatus=partial (expected complete)` |
| (2) all skipped: `all-skipped` (`tests 2 pass 0 fail 0 cancelled 0 skipped 2 todo 0`) | 1 | failed | 0 | `complete` / tests 2, pass 0, skipped 2 | `executed=0 (must be > 0; tests=2 skipped=2 todo=0 cancelled=0)` |
| (3) mixed executed/skipped/todo: `mixed-executed` (`tests 4 pass 2 skipped 1 todo 1`) | 0 | passed | 0 | `complete` / tests 4, pass 2, skipped 1, todo 1 | null (executed 2 > 0) |
| (3) positive fail on exit 0: `positive-fail-exit0` | 1 | failed | 0 | `complete` / tests 2, pass 1, fail 1 | `fail=1 (must be 0)` |
| (3) positive cancelled on exit 0: `positive-cancelled-exit0` | 1 | failed | 0 | `complete` / tests 2, pass 1, cancelled 1 | `cancelled=1 (must be 0)` |
| (5) non-opt-in count-less: `plain-no-flag` (`true`) | 0 | passed | 0 | `unknown` / null | null (behavior unchanged) |
| (5) non-opt-in partial: `partial-no-flag` | 0 | passed | 0 | `partial` / missing fields null | null (behavior unchanged) |

Non-JSON diagnostic observed for `no-count`: `[require_executed_tests] no-count failed condition: countsStatus=unknown (expected complete) (countsStatus=unknown counts=none exit=0)` with summary `ok=false ... failed=1`. JSON results include check `name`, `countsStatus`, `counts`, `requireExecutedTests: true`, and machine-readable `failedCondition`. Contract-failed runs wrote no passing receipt (verified via `--status --json` / receipt checks).

Case (4) cache fixture (`contract-check` requires `require_executed_tests: true`; host load `1.96 1.38 2.19 6/574 2277369` → `1.96 1.38 2.19 3/589 2277581`):

| Step | Exit | Status / execution | countsStatus | Observation |
|---|---:|---|---|---|
| Fresh compliant run (`--no-cache`) | 0 | passed / executed | complete | ran count 1; `all 2 tests passed` parses complete |
| Second run (cache enabled) | 0 | hit / cached | complete | ran count still 1; compliant receipt accepted |
| Tamper stored receipt to legacy/incomplete (`delete countsStatus`, partial counts) then `--status` | 0 | not in passedChecks | n/a | cached legacy receipt cannot bypass status contract |
| Legacy receipt + failing exit-0 command (no counts) | 1 | failed / executed | unknown | treated as miss, re-run, failed closed with `countsStatus=unknown (expected complete)`; no passing receipt |
| `--no-cache` with failing exit-0 command | 1 | failed / executed | unknown | re-ran and re-enforced contract |
| `--no-cache` after restoring compliant output | 0 | passed / executed | complete | `--no-cache` re-enforced and passed; `--status` lists contract-check again |

### Limitations

- Full final quality gate and 240s→900s timeout campaign were intentionally not run in this ticket (wave1-06/wave1-10 scope). The fixture tree was disposable under `/tmp` and cleaned up; reproducible coverage lives in `tools/quality-gate.test.mjs` (`cons-04` tests). Host load was moderate-low during the 28.5 s test suite; no timing conclusion is drawn from durations here.
