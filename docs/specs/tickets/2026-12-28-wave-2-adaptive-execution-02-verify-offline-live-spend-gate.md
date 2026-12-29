---
id: "wave2-02"
status: done
blocked-by: []
---

# wave2-02: Verify the offline benchmark preflight and the wave1-09 live-spend block

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R2
**Blocked by:** None
**Status:** done
**Conflict group:** bench runner/results read-only preflight (serialize with wave2-03/04/14)

## Scope
Verify token-free `BENCH-01` preflight and that [wave1-09](2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md) remains the single recorded live-spend authorization gate; preserve its blocked state, never duplicate its authorization block, and keep offline/stub/dry-run/unit work usable without live calls.

## Exclusions
No live model/provider/network call, token spend, real credentials, host-profile reads, or live result cells; no marking `BENCH-01` Done, inventing approval, editing wave1-09, or making offline/P0/R10 work depend on the live gate. Cross-spec references remain text links only.

## Acceptance criteria
- [x] wave1-09 Evidence still records no explicit live-spend authorization (scope/models/tasks/budget) and stays blocked; `BENCH-01` stays open; no duplicate live-spend gate or approval is added.
- [x] Offline preflight passes: `--list`, clean-fixture `--dry-run`, and bench unit tests; `tools/bench/results` contains only `README.md` and `offline/paired-first-request.json` with no unexpected live cells.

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

### Revision and live-spend gate

- Validation revision: `b50c9dab25a5c2facccbf56455c29d8e645c15fd` on local `feature/wave2-adaptive`, created from freshly fetched `origin/dev` `315be72df47e20c9c7ad589594ae4696b11d54c6` and fast-forwarded only to Wave 1 HEAD `1a883374ba53e8fc19d52aaef479f964a5a47747` (Wave 1 was not integrated in `dev`; no reset, no push, no Wave 1 modification). Wave 2 planning files are in `b50c9da`. Host load at preflight start: `0.37 0.30 0.36 4/544 2627952`.
- Read wave1-09 Evidence (`docs/specs/tickets/2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md`): `status: blocked`, and Evidence still records **no explicit live-spend authorization** (no authorizing scope, models/tasks, or budget). `ROADMAP.md` keeps `BENCH-01` **In progress** (not Done). No duplicate gate or approval was added; wave1-09 was not edited.
- `find tools/bench/results -type f | sort` returned only `tools/bench/results/README.md` and `tools/bench/results/offline/paired-first-request.json`; README confirms live cells require wave1-09 authorization. No unexpected live cells exist.

### Token-free preflight commands

- `node tools/bench/run.mjs --list` → exit `0`; listed 14 tasks with effective repos plus the `models` line.
- Default `--dry-run` without `--repo`: expected clean fixture `.worktrees/bench-fixture` is absent in this checkout, so the runner exited `1`, started no cell, and named the missing fixture and fix. This is an existing fixture gap, not a preflight pass by itself.
- Clean-fixture dry-run using the supported `--repo` clean checkout: `node tools/bench/run.mjs --state vanilla --vanilla --tasks head-hash --models fast-model --dry-run --repo /home/ubuntu/advanced-harness-engineering/.worktrees/w1-bench` → exit `0`, output `vanilla fast-model head-hash /home/ubuntu/advanced-harness-engineering/.worktrees/w1-bench` and `1 cell(s)`. Fixture `.worktrees/w1-bench` was clean (0 status lines before and after; HEAD `dcd2c8bec4a6a001a8b5549e0c97ba43e769338c`); no worktree was mutated.
- `node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts` → exit `0`; 75 tests, 75 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo (`duration_ms 10978.847204`).
- Manual observation: read wave1-09 Evidence and `tools/bench/results/README.md`; `git status --short` was clean before this evidence edit. No live model/provider/network call, token spend, credentials, or real host-profile reads occurred. Offline/unit work remains usable without the live gate.
- Limitations: `.worktrees/bench-fixture` is not present, so the recorded clean dry-run uses a clean `--repo` checkout as documented in the bench README and as wave1-08 did. No live acceptance or efficiency result is claimed; `BENCH-01` remains blocked/open.
