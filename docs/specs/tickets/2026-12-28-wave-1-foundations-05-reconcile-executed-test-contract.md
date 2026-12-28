---
id: "wave1-05"
status: ready
blocked-by: ["wave1-01"]
---

# wave1-05: Reconcile the in-flight opt-in executed-test contract without overwriting active work

**Parent:** [Wave 1 foundations integration specification](../2026-12-28-wave-1-foundations.md)
**Requirements:** R4
**Blocked by:** wave1-01
**Status:** ready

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

- [ ] All five assessment cases are covered and observed: (1) no/unknown/partial counts fail closed even on exit 0; (2) all-skipped complete summary fails; (3) mixed suites with passing executed tests pass while skipping individual tests, and positive fail/cancelled counts fail even on exit 0; (4) cached compliant result passes, cached incomplete/legacy receipt cannot bypass (miss/rerun or fail closed), and `--no-cache` re-enforces; (5) non-opt-in/count-less commands and unrelated checks behave exactly as before.
- [ ] `executed = tests - skipped - todo - cancelled` and `pass > 0` are enforced; missing counts are never defaulted; an exit-0 empty or all-skipped suite cannot pass under opt-in.
- [ ] Diagnostics identify the check name, counts/status, and failed condition (including machine-readable failure detail where the runner emits JSON); contract failures are not written as passing receipts.
- [ ] In-flight edits are reconciled in place rather than duplicated or overwritten; only gaps against the contract are changed, with the active worker's unrelated changes preserved.
- [ ] Evidence records revision, commands, exit/results, host load, and limitations; `.agent/quality.yaml` timeout values are unchanged by this ticket.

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
