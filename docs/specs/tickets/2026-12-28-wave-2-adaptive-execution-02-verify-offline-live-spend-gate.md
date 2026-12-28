---
id: "wave2-02"
status: ready
blocked-by: []
---

# wave2-02: Verify the offline benchmark preflight and the wave1-09 live-spend block

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R2
**Blocked by:** None
**Status:** ready
**Conflict group:** bench runner/results read-only preflight (serialize with wave2-03/04/14)

## Scope
Verify token-free `BENCH-01` preflight and that [wave1-09](2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md) remains the single recorded live-spend authorization gate; preserve its blocked state, never duplicate its authorization block, and keep offline/stub/dry-run/unit work usable without live calls.

## Exclusions
No live model/provider/network call, token spend, real credentials, host-profile reads, or live result cells; no marking `BENCH-01` Done, inventing approval, editing wave1-09, or making offline/P0/R10 work depend on the live gate. Cross-spec references remain text links only.

## Acceptance criteria
- [ ] wave1-09 Evidence still records no explicit live-spend authorization (scope/models/tasks/budget) and stays blocked; `BENCH-01` stays open; no duplicate live-spend gate or approval is added.
- [ ] Offline preflight passes: `--list`, clean-fixture `--dry-run`, and bench unit tests; `tools/bench/results` contains only `README.md` and `offline/paired-first-request.json` with no unexpected live cells.

## Failure conditions
- Spending tokens, calling a provider, writing live cells, claiming acceptance/efficiency, marking `BENCH-01` Done, inventing approval, editing wave1-09, or gating offline/P0/R10 work behind the live run.

## Validation
```sh
find tools/bench/results -type f
node tools/bench/run.mjs --list
node tools/bench/run.mjs --state vanilla --vanilla --tasks head-hash --models fast-model --dry-run
node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts
```
Manual: read wave1-09 Evidence and `tools/bench/results/README.md`; inspect `git status --short` for unexpected live result cells.

## Evidence
_Pending — record revision, commands, results, and limitations._
