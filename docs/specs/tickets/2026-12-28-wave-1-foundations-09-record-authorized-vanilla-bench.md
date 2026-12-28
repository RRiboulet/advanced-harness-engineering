---
id: "wave1-09"
status: blocked
blocked-by: ["wave1-08"]
---

# wave1-09: Run authorized vanilla Pi baseline tasks and record acceptance-first results (P1)

**Parent:** [Wave 1 foundations integration specification](../2026-12-28-wave-1-foundations.md)
**Requirements:** R6
**Blocked by:** wave1-08
**Status:** blocked

**Priority:** P1 preparatory BENCH-01. **Execution gate:** explicitly blocked pending recorded live spend authorization; do not execute live model calls before that authorization. Never upstream of P0 or wave1-10.

## Scope

Only after explicit recorded live spend authorization (authorizing scope, models/tasks, and budget) and wave1-08's preserved protocol/clean fixtures, run the authorized representative benchmark tasks for the vanilla Pi baseline arm using the same models and repository snapshots as the paired state. Record acceptance results first (task check pass/fail), then efficiency metrics. Write reproducible result files under `tools/bench/results/` using the runner's existing schema, with protocol, versions, host load, failures, and limitations recorded. This ticket is P1 preparatory and must not gate P0 completion or any wave1-02..08/10 ticket.

Read-only preflight is allowed before wave1-01 completes; live spend and any mutations require wave1-01 preservation and the explicit authorization gate above. Because this ticket depends on wave1-08, it naturally follows wave1-08 but is never upstream of P0.

## Exclusions

No live model/token spend or network calls without explicit recorded authorization; no execution before wave1-08 and the authorization gate; no running on dirty fixtures; no measurement depending on ephemeral temp files; no claiming efficiency/acceptance without acceptance results; no modifying tasks, checks, models, or prompts post hoc to improve results; no real credential leakage; no inclusion in the wave1-10 P0 gate/same-HEAD requirement.

## Acceptance criteria

- [ ] Explicit live spend authorization is recorded in the ticket Evidence before any live call, including authorized scope/models/tasks/budget; absent authorization, stop without live spend and record that state.
- [ ] Clean fixtures, pinned repository snapshot, models, and preserved protocol from wave1-08 are confirmed; representative task results are recorded per cell with acceptance check result first, followed by efficiency metrics, protocol/versions, host load, failures, and limitations.
- [ ] Result files are committed under `tools/bench/results/` in the existing runner schema and are reproducible from repository artifacts; no ephemeral temp-only evidence.
- [ ] Evidence explicitly records P1 status and that wave1-09 is not required by or upstream of wave1-10/P0; paired baseline/changed revisions are allowed to differ per the R7 exemption.

## Failure conditions

- Live tokens are spent without explicit recorded authorization, outside the authorized scope, or before wave1-08/preconditions are satisfied.
- Runs occur on dirty fixtures, use unrecorded/ephemeral measurement inputs, or leak credentials/real profile data.
- Efficiency comparisons or acceptance claims are made without prior acceptance results; task checks/models/prompts are altered to pass.
- Failed/blocked runs are hidden, or wave1-09 is made a gate/dependency for P0 or wave1-10.

## Validation

Manual observations before any invocation: paste the explicit live spend authorization into Evidence, verify wave1-08's preserved protocol/clean fixture and `git status --short` clean fixture state, record `cat /proc/loadavg` and `ps`, and record authorized models/tasks. Only then run the exact authorized invocation, for example:

```sh
node tools/bench/run.mjs --state vanilla --vanilla --tasks <authorized-tasks> --models <authorized-models>
node tools/bench/summarize.mjs --state vanilla
```

Do not execute the live invocation in this ticket without authorization. Verify acceptance results precede any efficiency comparison, inspect committed result JSON under `tools/bench/results/` for schema/revision/host-load/failures/limitations, and record all commands, exits, and limitations in Evidence. If unauthorized, record the blocked status without running.

## Evidence

### Blocked — no live spend authorization recorded (P1, not a P0 gate)

- Checked ticket Evidence before any live invocation: **no explicit live spend authorization is recorded** (no authorizing scope, models/tasks, or budget). Per the execution gate, stopped without running any live model call or `node tools/bench/run.mjs` model run.
- No live tokens were spent, no network/model provider was called, no `tools/bench/results/<state>/...` result cell was written, and no prompts/models/tasks were changed. Wave1-08's token-free preserved protocol/artifact is at `tools/bench/offline-paired.mjs`, `tools/bench/README.md`, and `tools/bench/results/offline/paired-first-request.json`; it is only a fixed-prompt first-request offline observation, not representative task acceptance or an efficiency comparison.
- Status is recorded as **blocked** pending explicit live spend authorization and subsequent authorized representative vanilla task runs plus `summarize.mjs` comparison. This ticket is P1 preparatory and must not gate P0, wave1-10, or any wave1-02..08 ticket; paired baseline/changed revisions remain allowed to differ per the R7 exemption.
- Commands run: verification of existing ticket evidence/state only; no live `run.mjs` invocation was executed (the validation example is deliberately not run). Failures/limitations: blocked by absent authorization, so no acceptance results or efficiency metrics exist yet.
