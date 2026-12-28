---
id: "turn-fetch-02"
status: done
blocked-by: ["turn-fetch-01"]
---

# turn-fetch-02: Remove redundant Git launches without changing snapshots

**Parent:** [Reduce per-turn Git overhead and bound web fetch latency](../2026-12-27-git-turn-overhead-and-fetch-deadlines.md)
**Requirements:** R2, R3
**Blocked by:** turn-fetch-01
**Status:** done

## Scope

Use the measured opportunity from turn-fetch-01 in `.pi/extensions/git-checkpoint.ts`. Test real captures and restores, injected failures and review observations across mutations. Touch orchestrator code only if profiling justifies it.

## Exclusions

No cross-turn state cache, checkpoint format or restore policy changes, weaker review checks or moving work to another hook.

## Acceptance criteria

- [x] A deterministic test counts at least one fewer Git launch per ordinary successful capture than baseline. Total turn launches do not increase.
- [x] Compare tree IDs, new snapshot parents, duplicate restore targets and restored bytes for clean, staged, unstaged, untracked and same-size edits, including linked worktrees. Capture leaves real index bytes, files and refs unchanged.
- [x] Switch branches and edit between observations. Check fresh HEAD, tree and review decisions against baseline. Outside Git, unborn HEAD, unresolved HEAD tree and failed shadow writes retain prior statuses, notifications and temporary-index cleanup.
- [x] Report paired counts and latency deltas, including neutral or slower outcomes. Investigate regressions before claiming a speedup.

## Validation

Run G-test and G-profile from the parent spec. Alternate baseline and candidate for 20 paired samples per case using the recorded fixtures, including mutation checks.

```sh
node --test .pi/extensions/subagent/test/git-checkpoint.test.ts .pi/extensions/subagent/test/orchestrator-delegation.test.ts
node tools/branch-base.mjs
node tools/quality-gate.mjs --stage final_gate
```

Before closing #25, record the root cause, actual commands, results, failures and residual limitations. A timed-out gate is not a pass.

## Evidence (implementation and paired profiling for #25)

- Root cause: `captureShadowSnapshot` ran two sequential `rev-parse` probes for `HEAD` and `HEAD^{tree}` although only the HEAD SHA is used. Both probes still mattered because either failure yields `no-head`. Fix in `.pi/extensions/git-checkpoint.ts`: one `rev-parse --revs-only HEAD HEAD^{tree}` per capture, accepting only exactly two same-length 40/64-hex lines; otherwise return `no-head` (no notification, preserving unborn HEAD and unresolved-tree behavior). `commit-tree` parent is still the freshly observed HEAD; no cross-turn cache, checkpoint-format, restore-policy or orchestrator change was made.
- Deterministic coverage in `.pi/extensions/subagent/test/git-checkpoint.test.ts`: ordinary successful capture launches 6 Git processes (3 `rev-parse`, combined `--revs-only HEAD HEAD^{tree}`, one fewer than baseline 7); unresolved HEAD tree maps to `no-head` without notify; injected `add`/`write-tree` failures notify and clean temporary indexes while leaving the real index bytes unchanged (shim log parser fixed to preserve a leading tab when `GIT_INDEX_FILE` is empty); linked-worktree capture/restore uses the linked index and leaves both real indexes untouched; branch switch + edit between observations reobserves HEAD/tree and fresh review evidence.
- G-test: `node --test .pi/extensions/subagent/test/git-checkpoint.test.ts .pi/extensions/subagent/test/orchestrator-delegation.test.ts` → **237 passed, 0 failed** (exit 0).
- G-profile paired invocation: `node tools/profile-git-turn-overhead.mjs --baseline-module HEAD:.pi/extensions/git-checkpoint.ts --candidate-module .pi/extensions/git-checkpoint.ts --samples 20 --out /tmp/git-profile-paired.json` → exit 0; 240 samples (2 sizes x 3 cases x 20 pairs), 0 failures. Baseline sha256 `e718ded8dab6...` (`HEAD:.pi/extensions/git-checkpoint.ts`), candidate sha256 `ffd760aa3101...`. Revision `ac508b6961de8b2e644eb4c1bf572caa82484445` dirty from unrelated edits; `git version 2.43.0`, Node `v24.22.2`, 2 CPUs, host load `2.35 9.99 11.01` → `12.14 10.40 10.89`. Same fixtures/setup as turn-fetch-01, with 1 warm-up per state/case and alternating baseline/candidate pair order. Raw JSON at `/tmp/git-profile-paired.json`.
- Paired counts were deterministic in every pair (120/120 pairs): baseline → candidate launches **clean 22→21, duplicate 21→20, dirty 22→21** at both sizes; every pair had launch delta **-1**, with no increase in any other hook owner (review 6, bash-post 5, bash-pre 4 unchanged). Checkpoint launches moved 7→6 (clean/dirty) and 6→5 (duplicate).

| files | case | launches base→cand | turn med base→cand (|p95) | paired turn delta med\|p95 | paired capture delta med\|p95 |
| ---: | --- | ---: | --- | ---: | ---: |
| 100 | clean | 22→21 | 244.37\|444.21 → 228.64\|503.46 | -12.42\|59.25 | -7.90\|53.39 |
| 100 | duplicate | 21→20 | 453.83\|557.38 → 465.32\|566.38 | +6.83\|102.12 | -5.33\|34.69 |
| 100 | dirty | 22→21 | 501.09\|881.04 → 513.26\|760.54 | -24.25\|98.00 | -35.39\|26.23 |
| 10,000 | clean | 22→21 | 801.33\|1078.77 → 725.66\|900.53 | -59.83\|37.70 | -27.16\|79.88 |
| 10,000 | duplicate | 21→20 | 695.00\|915.37 → 676.73\|1191.96 | -6.05\|276.59 | -30.71\|75.05 |
| 10,000 | dirty | 22→21 | 745.79\|1384.73 → 708.54\|1210.26 | -47.74\|155.05 | -33.18\|71.14 |

- Latency: paired median turn deltas were negative in five cases and +6.83 ms (neutral/noise) in the 100-file duplicate case; capture median deltas were negative in all six cases. p95 deltas were positive in several cases because the host was heavily loaded and 2 CPUs were shared (load rose 2.35→12.14); no launch-count regression occurred and the deterministic launch reduction is the claimed improvement, not a guaranteed percentage speedup.
- Semantic parity (`--verify`, all 5 scenarios matched, 0 mismatches): clean create/duplicate/restore tree+parent+bytes+index unchanged; mixed dirty staged/unstaged/deletion/untracked/ignored restore; linked-worktree index selection; branch switch + edit + fresh review evidence; unborn HEAD and existing-HEAD-with-unresolved-tree statuses. Also captures leave real index bytes, files, HEAD/refs unchanged in parity checks.
- Residual limitations: timing is host-dependent and not a CI gate; per-sample profile does not exercise nested restore/checkout failure or injected failed shadow writes (G-test covers them); orchestrator worklog/settlement hooks are outside this tool-call profile. `node tools/branch-base.mjs` and full `node tools/quality-gate.mjs --stage final_gate` were intentionally not run in this delegated pass (parent-coordinated); this is the only remaining closing check for #25.

### Blocking review finding TF-GIT-001 resolution

- Fixed only `tools/profile-git-turn-overhead.mjs` and this ticket. The profiler now removes every inherited `GIT_*` variable before any Git command or extension hook (including `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_CONFIG_*`, object alternates, common-dir and trace variables), restores the inherited values in `finally`, and sets only controlled deterministic values (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_SYSTEM=/dev/null`, `GIT_TERMINAL_PROMPT=0`, fixed author/committer dates). This also covers module resolution via `git show` and profile metadata reads.
- Added realpath containment verification using `git rev-parse --show-toplevel --absolute-git-dir --git-path index`: the fixture top-level must equal the disposable fixture realpath and gitdir/index must be inside it. It runs after fixture `git init` (before fixture config/commit), before `reset --hard`/`clean`, and before dirty-fixture mutations, refusing destructive work if Git resolves outside the fixture.
- Hostile-environment check: a disposable sacrificial repo with a tracked sentinel, dirty tracked edit, untracked sentinel and committed baseline was targeted by inherited `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM`, `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_*`/`GIT_CONFIG_VALUE_*`, `GIT_CONFIG_PARAMETERS`, `GIT_CEILING_DIRECTORIES`, `GIT_TRACE` and `GIT_TRACE2_EVENT`. Ran `node tools/profile-git-turn-overhead.mjs --module HEAD:.pi/extensions/git-checkpoint.ts --sizes 4 --cases clean,dirty --samples 1 --warmup 0 --out /tmp/git-profile-hostile-smoke.json` → exit 0. Sacrificial file-content manifest, `show-ref`, `HEAD`, index bytes, `status --porcelain=v1 -uall`, tracked sentinel and untracked sentinel were all unchanged, and no hostile trace files were created.
- Profile smoke after the fix: `node tools/profile-git-turn-overhead.mjs --sizes 4 --cases clean --samples 1 --warmup 0 --out /tmp/git-profile-smoke.json` → exit 0, 1 sample, 0 failures, 21 launches (`git-checkpoint.ts` 6, review 6, bash-post 5, bash-pre 4). Paired smoke with parity verification: `node tools/profile-git-turn-overhead.mjs --baseline-module HEAD:.pi/extensions/git-checkpoint.ts --candidate-module .pi/extensions/git-checkpoint.ts --sizes 4 --cases clean --samples 1 --warmup 0 --out /tmp/git-profile-paired-smoke.json` → exit 0, 0 failures, launch delta -1, semantic parity matched.
