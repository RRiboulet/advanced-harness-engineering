---
id: "wave1-03"
status: done
blocked-by: ["wave1-01"]
---

# wave1-03: Verify CONS-02 checkpoint exit evidence and reuse turn-fetch-01/02

**Parent:** [Wave 1 foundations integration specification](../2026-12-28-wave-1-foundations.md)
**Requirements:** R2
**Blocked by:** wave1-01
**Status:** done

## Scope

Verify the missing exit evidence for CONS-02 on the integrated tree by linking to and reusing the completed implementation and procedures in [turn-fetch-01](2026-12-27-git-turn-overhead-and-fetch-deadlines-01-profile-turns.md) and [turn-fetch-02](2026-12-27-git-turn-overhead-and-fetch-deadlines-02-reduce-git-launches.md). Preserve both completed tickets and their evidence; do not reimplement the combined checkpoint probe, change checkpoint/restore behavior, or add profiling code. Rerun their focused tests and their paired profiling/semantic-parity procedure against the integrated tree and record the previously missing exit evidence here: exact commands, revision/HEAD, host load, exit status/results, counts/latency deltas, parity outcomes, and limitations.

Read-only preflight is allowed before wave1-01 completes; no mutation or worktree changes before wave1-01's preservation record.

## Exclusions

No production implementation or optimization changes, no new checkpoint/restore policy, no persistent/cross-turn state cache, no moving Git launches to another hook, no changes to `turn-fetch-01`/`turn-fetch-02` files or status. No reimplementation of completed turn-fetch work and no external `blocked-by` dependency on turn-fetch tickets.

## Acceptance criteria

- [x] Focused tests from the parent spec and turn-fetch-02 pass on the integrated tree: `git-checkpoint.test.ts` and `orchestrator-delegation.test.ts`, with exact command, revision, exit code, test counts, and host load recorded.
- [x] Semantic parity against the baseline is verified on clean, duplicate, dirty, and linked-worktree fixtures using turn-fetch-02's parity procedure: matching tree IDs, new snapshot parents, duplicate restore targets, restored bytes, and unchanged real index bytes/files/refs; branch switch/edit reobserves fresh evidence; outside Git, unborn HEAD, unresolved HEAD tree, and failed shadow writes retain prior statuses, notifications, and temporary-index cleanup.
- [x] Paired clean/duplicate/dirty/worktree profiling reuses the recorded fixtures and shows at least one fewer Git launch on an ordinary capture with no increase in total per-turn launches and no launch increase in any other hook owner; paired counts and latency deltas (including neutral/slower outcomes) are recorded.
- [x] Evidence confirms no persistent state cache or new checkpoint format was added and links to the completed turn-fetch-01/02 implementation/evidence rather than duplicating it.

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

## Evidence

### Revision, environment, and scope

- Validation revision: `05728ad72975b93a2576d53381953f95e7aeab69` on local branch `w1-git` at `.worktrees/w1-git` (created from `feature/wave1-foundations`; `dev` `315be72df47e20c9c7ad589594ae4696b11d54c6` remains an ancestor). Focused tests and the paired profile ran with a clean worktree before this ticket edit; after the evidence edit only this ticket is modified in this worktree (`git status --short`).
- Sources reused without reimplementation: completed [turn-fetch-01](2026-12-27-git-turn-overhead-and-fetch-deadlines-01-profile-turns.md), [turn-fetch-02](2026-12-27-git-turn-overhead-and-fetch-deadlines-02-reduce-git-launches.md), and their already-published `tools/profile-git-turn-overhead.mjs` procedure. Both upstream ticket files remain `done` and unchanged (`git diff --name-only -- <both paths>` empty), and no production, profiling, checkpoint, test, or other ticket file was edited by wave1-03.
- No production or policy change: `.pi/extensions/git-checkpoint.ts` at HEAD has sha256 `ffd760aa3101e9cd916ea1f3fe39174766c65dc622881ab0056010e081408222` (same as before this ticket); there is no persistent/cross-turn state cache, no new checkpoint format, no restore/checkpoint policy change, and no Git launch moved to another hook. All optimization implementation remains the linked turn-fetch-02 work in commit `17b0675` (`fix(harness): share the web fetch deadline and consolidate checkpoint Git probes (#56)`).
- Baseline provenance: turn-fetch-01 recorded baseline revision `ac508b6961de8b2e644eb4c1bf572caa82484445` with profiled module sha256 `e718ded8dab6277b2a80d2da143f9b31e0f595b2d73132a2891a1bd81587f2b4`. That commit object is absent from this sanitized repository (`git cat-file -t ac508b69...` fails), but the exact recorded baseline module bytes are preserved in ancestor `d6ea6ca:.pi/extensions/git-checkpoint.ts` (sha256 `e718ded8dab6277b2a80d2da143f9b31e0f595b2d73132a2891a1bd81587f2b4`), so paired profiling used `d6ea6ca:.pi/extensions/git-checkpoint.ts` as the baseline module reference. This is reproducible from Git history plus the committed profiler, not from an ephemeral `/tmp` source file.
- Environment: Linux `7.0.0-1016-oracle arm64`, 2 CPUs, `git version 2.43.0`, Node `v24.22.2`. Host load (`cat /proc/loadavg`) before focused tests `0.36 0.83 1.51 1/540 2316834` -> after `0.68 0.88 1.53 2/539 2318454`; before paired profile `0.63 0.87 1.52 5/549 2318628` -> after `1.64 1.16 1.55 2/550 2362769`. `ps -eo pid,ppid,stat,%cpu,%mem,comm,args --sort=-%cpu | head -15` before/after both runs showed only low-CPU `pi` workers (about 2-6%), the embeddings router (~1.4%), containerd/dockerd (~0.2-0.3%), and no competing load-producing process.

### Focused tests

```sh
cd .worktrees/w1-git
node --test .pi/extensions/subagent/test/git-checkpoint.test.ts .pi/extensions/subagent/test/orchestrator-delegation.test.ts
# exit 0 — tests 237, suites 0, pass 237, fail 0, cancelled 0, skipped 0, todo 0; duration_ms 12780.876209
```

Relevant rerun coverage in `git-checkpoint.test.ts` passed: ordinary successful capture launches 6 Git processes / 3 `rev-parse` (one combined `--revs-only HEAD HEAD^{tree}`, one fewer than baseline); existing HEAD with unresolved tree maps to `no-head` with no notification; failed shadow writes (`add` and `write-tree`) report an error, notify once, remove temporary `pi-git-checkpoint-*` indexes, and leave real index bytes unchanged; non-Git directory and unborn HEAD notify nothing; linked-worktree capture/restore uses the linked index and leaves both real indexes untouched; branch switch plus edit reobserves fresh HEAD/tree and fresh review diff evidence; restore failure/deletion/renaming/nested-directory cases remain green.

### Paired profiling (reusing turn-fetch-01/02 recorded fixtures)

```sh
cd .worktrees/w1-git
node tools/profile-git-turn-overhead.mjs \
  --baseline-module d6ea6ca:.pi/extensions/git-checkpoint.ts \
  --candidate-module .pi/extensions/git-checkpoint.ts \
  --samples 20 --out /tmp/w1-git-profile-paired.json
# exit 0 — 240 samples (2 sizes x 3 cases x 20 baseline/candidate pairs), 0 failed samples, parity mismatches 0
```

Profiler metadata: revision `05728ad72975b93a2576d53381953f95e7aeab69`, `dirty=false`; baseline sha256 `e718ded8dab6...`, candidate sha256 `ffd760aa3101...`; fixtures exactly 100 and 10,000 tracked files with recorded base SHAs/trees `aae885fdb559df045a23b407d8fac9b7abb06f98`/`f9a24abb9040d9994226f84c53ce228a76960be0` and `95d942e7a0d7c97560eb2177fa839c2f187ca013`/`acdb62d45eaaf52d9991b3c3bd09179f97341c34` (same fixture procedure as turn-fetch-01/02, 1 warm-up per state/case, alternating pair order). Raw JSON for this run is `/tmp/w1-git-profile-paired.json`; the non-ephemeral reproduction record is the committed profiler plus baseline ref `d6ea6ca` and the summary below.

Paired counts were deterministic in every one of 120/120 pairs: baseline -> candidate launches **clean 22->21, duplicate 21->20, dirty 22->21** at both sizes, with launch delta **-1** in every pair. Per-owner average launches/sample at both sizes: baseline `git-checkpoint.ts` 7 (clean/dirty) or 6 (duplicate), candidate 6 or 5, while `orchestrator/delegation-runtime.ts:review` 6, `bash-post` 5, and `bash-pre` 4 were unchanged in both states. No launch increase occurred in any other hook owner and total per-turn launches did not rise.

| files | case | launches base->cand | turn median\|p95 base -> cand (ms) | paired turn delta median\|p95 | paired capture delta median\|p95 |
| ---: | --- | ---: | --- | ---: | ---: |
| 100 | clean | 22->21 | 209.52\|234.05 -> 203.14\|216.74 | -10.14\|2.54 | -7.46\|-0.18 |
| 100 | duplicate | 21->20 | 197.48\|210.26 -> 190.59\|205.49 | -6.63\|0.34 | -7.49\|-3.56 |
| 100 | dirty | 22->21 | 215.97\|232.94 -> 206.28\|225.71 | -7.88\|11.75 | -9.92\|-3.73 |
| 10,000 | clean | 22->21 | 340.55\|385.56 -> 329.59\|357.85 | -16.03\|24.12 | -10.44\|-2.38 |
| 10,000 | duplicate | 21->20 | 338.48\|378.66 -> 324.88\|354.61 | -1.87\|30.47 | -9.97\|8.83 |
| 10,000 | dirty | 22->21 | 338.70\|362.06 -> 330.07\|362.59 | -11.39\|17.68 | -10.81\|3.14 |

Latency outcomes are reported without smoothing: all six paired **median** turn deltas and all six capture medians were negative, but several p95 deltas were positive and individual pairs were sometimes slower (for example paired turn max deltas +155.31 ms in 10,000-file duplicate and +120.54 ms in 10,000-file dirty, and capture max +35.45 ms / +29.05 ms); the host load also rose from 0.63 to 1.64 during the run on 2 shared CPUs. The deterministic claimed improvement is the one-launch reduction per capture, not a guaranteed latency percentage.

### Semantic parity outcomes

The profiler's paired `--verify` parity procedure reported **5/5 scenarios matched, 0 mismatches**:

- `clean-create-duplicate-restore`: created tree `58e083e89f1ae94a2af24703baf3702b9aa77fee` equals HEAD tree; snapshot parent equals HEAD `93348bf881c01365c32b9745b05ad98576443daa`; duplicate returns same checkpoint id/SHA; restore succeeds with original bytes and unchanged real index before/after.
- `mixed-dirty-capture-restore`: staged, unstaged, deletion, untracked, ignored, and same-size edits all captured in tree `5841ae7df82851efa8f2858a4fc645917d2b63dc` with parent `93348bf881c01365c32b9745b05ad98576443daa`; restore recreates exact file hashes (deleted path stays absent, untracked/ignored/staged-new bytes match), while real index bytes, tracked files at capture, and HEAD/branch remain unchanged.
- `linked-worktree-index`: capture tree `59c3f2bfc65f34e7c8c4b38840ffc6731042d58b` tracks linked-only and main-only edits, selects the linked index, and leaves main and linked real index bytes unchanged.
- `branch-switch-and-review-evidence`: before/after tree IDs differ, parents equal their respective fresh HEADs (`93348b...` then `40369b...`), branch is `other`, and review diffstat changes from one file to two files after the switch/edit.
- `outside-unborn-unresolved-statuses`: unborn HEAD and an existing HEAD with unresolved tree both return `no-head` unchanged from baseline. The non-Git status/no-notification path and failed shadow-write notification/temporary-index cleanup paths are covered by the focused tests above (the per-sample profiler intentionally does not inject shadow-write failures).

### Limitations

- The historical baseline commit `ac508b6961de8b2e644eb4c1bf572caa82484445` is not present in this sanitized repo; this run therefore used `d6ea6ca` whose checkpoint file sha256 exactly matches the recorded baseline sha256 `e718ded8...`.
- The existing profiler's per-sample paired cases are clean, duplicate, and dirty at 100 and 10,000 files; it has no per-sample linked-worktree timing case. Linked-worktree behavior was verified via the profiler's semantic-parity fixture and focused tests, and no profiling code was added because the ticket excludes reimplementing/extending profiling.
- Timing is host-dependent/noisy and not a CI threshold; p95 and outlier pairs include positive (slower) deltas as recorded above. The raw `/tmp/w1-git-profile-paired.json` is temporary, but the committed profiler, recorded fixture bases, baseline Git revision, and this ticket's summary reproduce the run.
- No full quality gate or `node tools/branch-base.mjs` run was performed in this delegated pass (focused tests only, no full suite); no timeout or failed sample is reported as a pass.
