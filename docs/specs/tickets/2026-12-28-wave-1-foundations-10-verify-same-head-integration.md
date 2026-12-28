---
id: "wave1-10"
status: ready
blocked-by: ["wave1-02", "wave1-03", "wave1-04", "wave1-05", "wave1-06", "wave1-07", "wave1-08"]
---

# wave1-10: Prove integrated nondeferred P0 work on one HEAD and record exemptions

**Parent:** [Wave 1 foundations integration specification](../2026-12-28-wave-1-foundations.md)
**Requirements:** R7
**Blocked by:** wave1-02, wave1-03, wave1-04, wave1-05, wave1-06, wave1-07, wave1-08
**Status:** ready

## Scope

Verify R7 on the single integrated branch at one recorded HEAD. Confirm all integrated, nondeferred P0 changes (R1-R5 and token-free R6 preparatory work) reside on that branch and HEAD, with no duplicate unmerged copy remaining authoritative. Reconcile the worktree/branch inventory from wave1-02 to prove only intended retained worktrees remain and no stale worktree was the sole evidence. Record any explicit P0 deferrals per the spec (what/why/owner) before capability work.

Run `node tools/branch-base.mjs`, the integrated quality gate (`node tools/quality-gate.mjs --stage final_gate`, with `--no-cache` when validating the cache contract), and rerun focused checks on the same HEAD for integrated nondeferred P0 items: R2 checkpoint tests/profiling counts, R3 web-search tests/offline clock, R4 quality-gate tests and timeout decision/evidence, R5 onboarding focused tests and TUI/bootstrap observations, token-free R6 checks (`--list`, `--dry-run`, bench unit tests), and manual R1/R5 evidence. Record revision, commands, exit/results, host load start/end, and limitations.

Explicit R7 exemptions: paired baseline/changed benchmark revisions and the blocked P1 live `BENCH-01` run (wave1-09) are exempt from the P0 gate and same-HEAD requirement. Do not include wave1-09 in the P0 dependency chain or require it for this proof.

## Exclusions

No implementation fixes, test/timeout weakening, or requirement changes to force a pass; failures/timeouts are recorded as failures/blockers and not hidden. No treating a timeout as pass, no skipping focused checks, no claiming same-HEAD evidence from stale/other worktrees, no duplicate authoritative branch, and no requiring the exempt P1 live run or paired baseline/changed revisions to share HEAD. Serialize any final profiling/timing runs and preserve host-load comparability.

## Acceptance criteria

- [ ] All integrated, nondeferred P0 changes reside on one integrated branch at one recorded HEAD; `git worktree list --porcelain`/`git branch -vv` and wave1-02 inventory confirm no duplicate unmerged copy is authoritative and no stale worktree is used as sole evidence.
- [ ] `node tools/branch-base.mjs` and `node tools/quality-gate.mjs --stage final_gate` pass on that HEAD; when validating the cache contract, the `--no-cache` gate also re-runs and passes; evidence records revision, commands, exit/results, host load start/end, and limitations.
- [ ] Focused checks for integrated nondeferred P0 items R2-R5 and token-free R6 checks are rerun on the same recorded HEAD, with results and any failures/limitations recorded; R1/R5 manual observations are linked.
- [ ] Timeouts are treated as failures; an empty or all-skipped suite under opt-in fails while individual skipped tests alongside passing executed tests are allowed; cached/legacy/incomplete receipt bypass is absent.
- [ ] Any explicit P0 deferral is recorded with rationale/owner per spec; paired baseline/changed revisions and blocked P1 live BENCH-01 (wave1-09) are explicitly recorded as exempt, not part of same-HEAD P0 evidence.

## Failure conditions

- HEAD differs across integrated nondeferred P0 evidence or candidate checks, or only stale worktrees were checked.
- A timeout is treated as a pass; an empty or all-skipped suite passes under opt-in; incomplete/legacy cached receipts bypass; focused checks are skipped or have unresolved failures.
- A duplicate unmerged copy remains authoritative, a P0 deferral is unrecorded, or wave1-09/live benchmark is required as P0/same-HEAD evidence.
- Evidence omits revision, commands, exit/results, host load, or limitations.

## Validation

Run from the integrated checkout and record `git rev-parse HEAD` before and after every gate/check group (all must match; record revision in Evidence):

```sh
node tools/branch-base.mjs
node tools/quality-gate.mjs --stage final_gate
# when validating cache contract:
node tools/quality-gate.mjs --stage final_gate --no-cache
```

Rerun focused checks on the same HEAD for integrated nondeferred items:

```sh
node --test .pi/extensions/subagent/test/git-checkpoint.test.ts .pi/extensions/subagent/test/orchestrator-delegation.test.ts
node --test .pi/extensions/subagent/test/web-search.test.ts
node --test tools/quality-gate.test.mjs
node --test .pi/extensions/subagent/test/onboarding-*.test.ts .pi/extensions/subagent/test/extension-load.test.ts
node tools/bench/run.mjs --list
node tools/bench/run.mjs --state vanilla --vanilla --tasks head-hash --models fast-model --dry-run
node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts
```

Manual observations: record `cat /proc/loadavg` and `ps` before/after timed runs; inspect gate receipts/results for exit, counts/status, and failed conditions; compare `git worktree list --porcelain`/`git branch -vv` against the remaining-inventory record; attach R1/R5 manual evidence and the explicit deferral/exemption table (including paired R6 revisions and wave1-09 P1 exemption). Record all commands, results, limitation notes, and revision in the ticket Evidence.
