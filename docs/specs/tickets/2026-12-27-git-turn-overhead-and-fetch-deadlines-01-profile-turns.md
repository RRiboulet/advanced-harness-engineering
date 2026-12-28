---
id: "turn-fetch-01"
status: done
blocked-by: []
---

# turn-fetch-01: Measure Git work across a complete turn

**Parent:** [Reduce per-turn Git overhead and bound web fetch latency](../2026-12-27-git-turn-overhead-and-fetch-deadlines.md)
**Requirements:** R1
**Blocked by:** None
**Status:** done

## Scope

Build a reproducible local profiling procedure for real Git with checkpoint and review hooks enabled. Trace Git launches by owner and command in `git-checkpoint.ts` and `orchestrator/delegation-runtime.ts`, plus elapsed time around the full turn. Save the procedure and baseline with the evidence for #25.

## Exclusions

No production optimization, persistent tracing, CI timing thresholds or assumptions that identical commands see identical state.

## Acceptance criteria

- [x] Before optimization, record clean initial, unchanged duplicate and mixed dirty turns on disposable small and large repositories (100 and 10,000 tracked files). Mark paths not exercised explicitly.
- [x] Report counts, median and p95 milliseconds, failures, revision, fixture setup, exact commands, Git/Node versions and host load. Separate command costs from full-turn latency.
- [x] Identify at least one candidate for consolidation and explain its observation boundary, including the `no-head` check when HEAD exists but its tree cannot resolve.

## Validation

Follow G-profile in the parent spec: reset between samples, warm up once and collect 20 baseline samples per case. Replay from the recorded instructions and compare command sequences. Keep the baseline revision available for paired runs in turn-fetch-02.

## Evidence (baseline profiling for #25)

- Procedure: `tools/profile-git-turn-overhead.mjs` creates disposable fixtures under an `mkdtemp` root, resets with `git reset --hard <base>` + `git clean -ffdxq` before every sample, warms up once per state/size/case, traces Git at the PATH boundary by owner/command, and measures wall time around the full hook turn and each hook phase. Each fixture has exactly `size` tracked files (`size - 1` generated `.ts` files plus `.gitignore`) and local fixture-only git identity; `GIT_AUTHOR_DATE`/`GIT_COMMITTER_DATE` are fixed at `2026-01-01T00:00:00 +0000`.
- Baseline invocation (recorded before the source change): `node tools/profile-git-turn-overhead.mjs --module .pi/extensions/git-checkpoint.ts --state baseline --samples 20 --out /tmp/git-profile-baseline.json`. Revision `ac508b6961de8b2e644eb4c1bf572caa82484445` (working tree dirty from unrelated edits; profiled module sha256 `e718ded8dab6...` matched `HEAD:.pi/extensions/git-checkpoint.ts`). Raw JSON remains at `/tmp/git-profile-baseline.json`.
- Environment: `git version 2.43.0`, Node `v24.22.2`, Linux `7.0.0-1016-oracle arm64`, 2 CPUs. Host load start `5.65 8.57 8.34 5/656` → end `12.85 9.96 8.87 13/679`. Timing is host-dependent and noisy; counts are deterministic. Tracked fixtures: 100-file base `aae885fd...`/tree `f9a24abb...`; 10,000-file base `95d942e7...`/tree `acdb62d4...`.
- Baseline results (20 samples each, 0 failures). Latency columns are median|p95 ms; turn includes all hooks, hook excludes the simulated mutation write, capture is the checkpoint hook:

| files | case | launches | turn ms | hook ms | capture ms |
| ---: | --- | ---: | ---: | ---: | ---: |
| 100 | clean | 22 | 612.10\|811.32 | 611.03\|807.18 | 191.77\|282.20 |
| 100 | duplicate | 21 | 459.43\|668.07 | 458.45\|664.14 | 132.58\|215.96 |
| 100 | dirty | 22 | 476.46\|557.64 | 472.12\|556.57 | 152.37\|209.54 |
| 10,000 | clean | 22 | 791.63\|905.68 | 787.39\|902.53 | 218.93\|269.63 |
| 10,000 | duplicate | 21 | 849.54\|1025.26 | 846.62\|1023.28 | 198.85\|289.73 |
| 10,000 | dirty | 22 | 872.18\|1243.21 | 869.10\|1234.20 | 278.41\|396.79 |

- Per-owner launch counts per sample (clean/dirty; duplicate omits checkpoint `commit-tree`): `git-checkpoint.ts` 7 (6 duplicate), `orchestrator/delegation-runtime.ts:review` 6, `bash-post` 5, `bash-pre` 4. Review commands: 2x `rev-parse --abbrev-ref HEAD`, 2x `rev-parse --show-toplevel`, `diff --stat HEAD`, `rev-parse --git-dir`. Pre-bash: `rev-parse --show-toplevel`, `rev-parse --verify HEAD`, `status --porcelain=v1 -uall -z`, `diff --numstat HEAD -z`. Post-bash adds `check-ignore -z --stdin`. Checkpoint clean/dirty commands: `rev-parse --is-inside-work-tree`, `rev-parse --verify HEAD`, `rev-parse HEAD^{tree}`, `rev-parse --git-path index`, `add -A`, `write-tree`, `commit-tree`; duplicate skips `commit-tree`.
- Separate command cost (baseline 10,000-file clean median|p95 ms): `add -A` 60.14|82.73, `write-tree` 21.79|32.59, `commit-tree` 8.53|14.81, `rev-parse HEAD^{tree}` 9.11|20.05, `rev-parse --verify HEAD` 6.67|13.60, `rev-parse --is-inside-work-tree` 7.19|13.59, `rev-parse --git-path index` 6.26|14.82. On 100 files those checkpoint commands were 7–12 ms medians. Full-turn latency includes Node hook overhead and all four hooks; capture is ~22–32% of turn time in this fixture, while per-command sums are smaller than phase latency due to spawn/Node overhead and host contention.
- Candidate consolidation identified: `rev-parse --verify HEAD` and `rev-parse HEAD^{tree}` exist to detect (a) unborn HEAD and (b) a HEAD whose tree cannot resolve. The tree output is otherwise unused, and both probes currently observe the repository at different instants. Combining them into one `rev-parse --revs-only HEAD HEAD^{tree}` observes both refs in a single Git process; strict validation of exactly two same-length 40- or 64-hex lines preserves `no-head` for unborn HEAD, non-zero exits, malformed output, and an existing HEAD with an unresolved tree.
- Paths not exercised per sample: restore from nested subdirectories / checkout failure, failed shadow writes, and orchestrator worklog/settlement hooks not triggered by this delegation tool-call sequence (covered by G-test or outside the turn profile). All four tuned hooks (`checkpoint`, `bash-pre`, `bash-post`, `review`) did run Git in every successful sample.
