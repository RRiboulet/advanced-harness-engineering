---
id: "wave1-03"
status: ready
blocked-by: ["wave1-01"]
---

# wave1-03: Verify CONS-02 checkpoint exit evidence and reuse turn-fetch-01/02

**Parent:** [Wave 1 foundations integration specification](../2026-12-28-wave-1-foundations.md)
**Requirements:** R2
**Blocked by:** wave1-01
**Status:** ready

## Scope

Verify the missing exit evidence for CONS-02 on the integrated tree by linking to and reusing the completed implementation and procedures in [turn-fetch-01](2026-12-27-git-turn-overhead-and-fetch-deadlines-01-profile-turns.md) and [turn-fetch-02](2026-12-27-git-turn-overhead-and-fetch-deadlines-02-reduce-git-launches.md). Preserve both completed tickets and their evidence; do not reimplement the combined checkpoint probe, change checkpoint/restore behavior, or add profiling code. Rerun their focused tests and their paired profiling/semantic-parity procedure against the integrated tree and record the previously missing exit evidence here: exact commands, revision/HEAD, host load, exit status/results, counts/latency deltas, parity outcomes, and limitations.

Read-only preflight is allowed before wave1-01 completes; no mutation or worktree changes before wave1-01's preservation record.

## Exclusions

No production implementation or optimization changes, no new checkpoint/restore policy, no persistent/cross-turn state cache, no moving Git launches to another hook, no changes to `turn-fetch-01`/`turn-fetch-02` files or status. No reimplementation of completed turn-fetch work and no external `blocked-by` dependency on turn-fetch tickets.

## Acceptance criteria

- [ ] Focused tests from the parent spec and turn-fetch-02 pass on the integrated tree: `git-checkpoint.test.ts` and `orchestrator-delegation.test.ts`, with exact command, revision, exit code, test counts, and host load recorded.
- [ ] Semantic parity against the baseline is verified on clean, duplicate, dirty, and linked-worktree fixtures using turn-fetch-02's parity procedure: matching tree IDs, new snapshot parents, duplicate restore targets, restored bytes, and unchanged real index bytes/files/refs; branch switch/edit reobserves fresh evidence; outside Git, unborn HEAD, unresolved HEAD tree, and failed shadow writes retain prior statuses, notifications, and temporary-index cleanup.
- [ ] Paired clean/duplicate/dirty/worktree profiling reuses the recorded fixtures and shows at least one fewer Git launch on an ordinary capture with no increase in total per-turn launches and no launch increase in any other hook owner; paired counts and latency deltas (including neutral/slower outcomes) are recorded.
- [ ] Evidence confirms no persistent state cache or new checkpoint format was added and links to the completed turn-fetch-01/02 implementation/evidence rather than duplicating it.

## Failure conditions

- Semantic parity is missing or mismatches the baseline.
- Launches move to another hook or total per-turn launches rise.
- A persistent state cache is added or restore/checkpoint policy changes.
- Any turn-fetch-01/02 file or completed status is modified, or verification depends on unresolved external dependencies.
- Evidence omits command, revision, exit/result, host load, or limitations; any failing check is reported as pass or a timeout is treated as a pass.

## Validation

Run from the repository root on the integrated tree and record outputs:

```sh
node --test .pi/extensions/subagent/test/git-checkpoint.test.ts .pi/extensions/subagent/test/orchestrator-delegation.test.ts
```

Reuse turn-fetch-01/02's `tools/profile-git-turn-overhead.mjs` paired procedure with the baseline module reference recorded there (for example `--baseline-module <recorded-baseline-rev>:.pi/extensions/git-checkpoint.ts --candidate-module .pi/extensions/git-checkpoint.ts --samples 20 --out <recorded-file>`), including the parity/semantic fixture transformations documented in turn-fetch-02. Record `cat /proc/loadavg` and `ps` before/after timing runs; do not compare timings taken under different host load. Manual observation: confirm `git status --short` shows no production changes from this ticket and the upstream turn-fetch ticket files are unchanged. Link the exact source tickets and any baseline artifact paths in the Evidence section; do not rely on ephemeral `/tmp` files as the only reproduction record.
