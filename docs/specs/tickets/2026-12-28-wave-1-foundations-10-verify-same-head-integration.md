---
id: "wave1-10"
status: done
blocked-by: ["wave1-02", "wave1-03", "wave1-04", "wave1-05", "wave1-06", "wave1-07", "wave1-08"]
---

# wave1-10: Prove integrated nondeferred P0 work on one HEAD and record exemptions

**Parent:** [Wave 1 foundations integration specification](../2026-12-28-wave-1-foundations.md)
**Requirements:** R7
**Blocked by:** wave1-02, wave1-03, wave1-04, wave1-05, wave1-06, wave1-07, wave1-08
**Status:** done

## Scope

Verify R7 on the single integrated branch at one recorded HEAD. Confirm all integrated, nondeferred P0 changes (R1-R5 and token-free R6 preparatory work) reside on that branch and HEAD, with no duplicate unmerged copy remaining authoritative. Reconcile the worktree/branch inventory from wave1-02 to prove only intended retained worktrees remain and no stale worktree was the sole evidence. Record any explicit P0 deferrals per the spec (what/why/owner) before capability work.

Run `node tools/branch-base.mjs`, the integrated quality gate (`node tools/quality-gate.mjs --stage final_gate`, with `--no-cache` when validating the cache contract), and rerun focused checks on the same HEAD for integrated nondeferred P0 items: R2 checkpoint tests/profiling counts, R3 web-search tests/offline clock, R4 quality-gate tests and timeout decision/evidence, R5 onboarding focused tests and TUI/bootstrap observations, token-free R6 checks (`--list`, `--dry-run`, bench unit tests), and manual R1/R5 evidence. Record revision, commands, exit/results, host load start/end, and limitations.

Explicit R7 exemptions: paired baseline/changed benchmark revisions and the blocked P1 live `BENCH-01` run (wave1-09) are exempt from the P0 gate and same-HEAD requirement. Do not include wave1-09 in the P0 dependency chain or require it for this proof.

## Exclusions

No implementation fixes, test/timeout weakening, or requirement changes to force a pass; failures/timeouts are recorded as failures/blockers and not hidden. No treating a timeout as pass, no skipping focused checks, no claiming same-HEAD evidence from stale/other worktrees, no duplicate authoritative branch, and no requiring the exempt P1 live run or paired baseline/changed revisions to share HEAD. Serialize any final profiling/timing runs and preserve host-load comparability.

## Acceptance criteria

- [x] All integrated, nondeferred P0 changes reside on one integrated branch at one recorded HEAD; `git worktree list --porcelain`/`git branch -vv` and wave1-02 inventory confirm no duplicate unmerged copy is authoritative and no stale worktree is used as sole evidence.
- [x] `node tools/branch-base.mjs` and `node tools/quality-gate.mjs --stage final_gate` pass on that HEAD; when validating the cache contract, the `--no-cache` gate also re-runs and passes; evidence records revision, commands, exit/results, host load start/end, and limitations.
- [x] Focused checks for integrated nondeferred P0 items R2-R5 and token-free R6 checks are rerun on the same recorded HEAD, with results and any failures/limitations recorded; R1/R5 manual observations are linked.
- [x] Timeouts are treated as failures; an empty or all-skipped suite under opt-in fails while individual skipped tests alongside passing executed tests are allowed; cached/legacy/incomplete receipt bypass is absent.
- [x] Any explicit P0 deferral is recorded with rationale/owner per spec; paired baseline/changed revisions and blocked P1 live BENCH-01 (wave1-09) are explicitly recorded as exempt, not part of same-HEAD P0 evidence.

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

## Evidence

### Revision, branch, diff, and worktree/branch inventory

- **Recorded revision:** `83f29db4e27bf1db700305894aaa5be300d2cc74` (`feature/wave1-foundations`), clean working tree (`git status --short` = 0 lines) before and after every run; `git rev-parse HEAD` was unchanged at each check group. No production/config/test files were edited by this ticket. After all verification runs, only `docs/specs/tickets/2026-12-28-wave-1-foundations-10-verify-same-head-integration.md` and `ROADMAP.md` are modified as uncommitted evidence docs, so the tested HEAD remains `83f29db` unchanged.
- **Environment/host:** `pi-agent-server`, `Linux 7.0.0-1016-oracle arm64`, 2 CPUs, Node `v24.22.2`, Git `2.43.0`, Pi `1.12.0`. Host load (`cat /proc/loadavg`) is recorded per run below; `ps` before runs showed only low-CPU `pi` workers (~2–7%), text-embeddings (~1.4%), containerd/dockerd (~0.2–0.3%), and no competing test workload. Runs were serialized; no profiling or gate ran concurrently.
- **Branch-base (exit `0`):** `node tools/branch-base.mjs` → `branch-base: correct — feature/wave1-foundations descends from origin/dev (315be72) and carries 14 commits of its own; next: git push -u origin feature/wave1-foundations && gh pr create --base dev --fill`. `origin/dev` is `315be72`. `git diff --stat origin/dev..HEAD` = 72 files changed, 22,229 insertions(+), 107 deletions(-), containing R1–R5 integrated work, onboarding, preserved bench protocol/artifact, and tickets/spec. `git worktree prune --dry-run --verbose` produced no output, exit `0`.
- **Registered worktrees (`git worktree list --porcelain`): 21 entries** = root plus 20 linked worktrees: the 16 from wave1-02's remaining inventory plus the five retained wave1 worktrees (below). Root and all five `w1-*` workspaces are clean (0 status lines). Historical preserved dirty workspaces remain unchanged as recorded in wave1-02: `.worktrees/fix/security-review-hardening` (1 modified test file) and `.worktrees/integration-perf-verify` (4 modified files). All other registered workspaces are clean. Manual `.worktrees/` inventory unchanged: 7 unregistered entries (`handoffs`, `retro-installer-base`, five broken `.git` `fix/*` folders with wave1-01 snapshots) and 4 container directories remain untouched; none is treated as a Git worktree or used as evidence.
- **Five retained `w1-*` branches/worktrees** (`git branch -vv`, `git merge-base --is-ancestor`, `git rev-list --count HEAD..<branch>`):

| Branch / worktree | HEAD | Ancestor of `83f29db`? | Unmerged commits | State / classification |
|---|---|---|---:|---|
| `w1-bench` / `.worktrees/w1-bench` | `dcd2c8b` | yes | 0 | clean; merged via `d5f01f2`; retained historical |
| `w1-checks` / `.worktrees/w1-checks` | `529c644` | yes | 0 | clean; merged via `70f853c`; retained historical |
| `w1-git` / `.worktrees/w1-git` | `2d0ff1c` | yes | 0 | clean; merged via `7911ddb`; retained historical |
| `w1-timing` / `.worktrees/w1-timing` | `0dd269f` | yes | 0 | clean; merged via `e32ec50`; retained historical |
| `w1-onb` / `.worktrees/w1-onb` | `4e027ef` | no | 5 | clean; onboarding content integrated by `ba3daa7`; retained historical, not authoritative |

`w1-onb` is not an ancestry ancestor of HEAD, but its tree content is fully carried into HEAD: `git diff --stat w1-onb HEAD -- .pi/extensions/onboarding scripts/bootstrap.sh package.json docs/specs/2026-12-27-onboarding.md README.md` is empty, and `git diff --name-status w1-onb HEAD` shows no deletions from `w1-onb` (only later HEAD merges modify other tickets/bench/timing files). No duplicate unmerged copy remains authoritative, and no stale worktree is the sole evidence for any integrated check. R1 manual classification/preservation remains linked at [wave1-01](2026-12-28-wave-1-foundations-01-inventory-preserve-worktrees.md) and [wave1-02](2026-12-28-wave-1-foundations-02-reconcile-stale-worktree-metadata.md); wave1-10 made no branch/worktree/file deletion or mutation.

### Integrated quality gate (R7/R4) — same HEAD `83f29db`

Exact command (serialized, shell timeout 650s; JSON output parsed for counts/durations):

```sh
cd /home/ubuntu/advanced-harness-engineering
timeout 650 node tools/quality-gate.mjs --stage final_gate --no-cache --json
```

- **Result:** exit `0`; `summary.ok=true`, `summary.complete=true`, `summary.wrapperExpired=false`, `treeHash=b684777393436d940026559f92f2cc16dc8fc5d73f1cb1edc0f01c550fbaca45` (`b68477739343`), `wrapper.elapsedMs=314484` (314.484s wall; `16:48:24Z` → `16:53:38Z`). Host load before `0.93 1.06 2.01 3/542 2512482`, after `5.60 6.22 4.16 3/544 2566083` (the after-load is the gate suite's own concurrency). `HEAD` and clean git status were unchanged before/after.
- **Steps/counts:** `steps.total=9`, `required=9`, `executed=9`, `cached=0`, `notRun=0`, `passed=9`, `failed=0`, `timeout=0`, `wrapperTimeout=0`. Executed counts aggregate: `tests=2859`, `pass=2859`, `fail=0`, `cancelled=0`, `skipped=0`, `todo=0`, `suites=13`, `steps=5` (all five count-bearing steps `countsStatus=complete`); cached counts all 0. `--no-cache` forced re-execution and re-enforced the opt-in `require_executed_tests` contract on cached/legacy/incomplete receipt cases (no cache hits).

| Step | Duration (ms) | Timeout (s) | Counts | Status |
|---|---:|---:|---|---|
| `syntax` | 346 | 300 | null (`countsStatus=unknown`, non-opt-in) | passed |
| `validate-skills` | 287 | 300 | null (`countsStatus=unknown`, non-opt-in) | passed |
| `rule-table` | 69 | 300 | null (`countsStatus=unknown`, non-opt-in) | passed |
| `skills-index` | 69 | 300 | null (`countsStatus=unknown`, non-opt-in) | passed |
| `self-test` | 27,076 | 240 | 80 tests / 80 pass / 0 fail / 0 cancel / 0 skip / 0 todo | passed |
| `pi-subagent-tests` | 235,574 | 240 | 2,585 tests / 2,585 pass / 0 fail / 0 cancel / 0 skip / 0 todo / 13 suites; `executedTests=2585` | passed |
| `worker-startup-smoke` | 6,007 | 180 | 4 tests / 4 pass / 0 fail | passed |
| `rule-table-tests` | 4,594 | 300 | 49 tests / 49 pass / 0 fail | passed |
| `tools-tests` | 40,243 | 300 | 141 tests / 141 pass / 0 fail | passed |

`pi-subagent-tests` completed under its 240s timeout (margin ~4.4s); no timeout or cancellation was treated as a pass. Gate limitation: JSON reports `outputTruncated=true`/`summary.diagnosticsComplete=false` and `truncatedSteps=["pi-subagent-tests"]` because stdout output exceeded the capture cap; its parsed counts are complete and the check passed. `summary.counts.unknownSteps` lists only the four count-less lint commands, whose non-opt-in behavior is intentionally unchanged.

### Focused checks R2–R5 and token-free R6 — same HEAD `83f29db`

All commands ran serially on clean `83f29db`; each exited `0` with `HEAD` and `git status --short` unchanged (0 status lines).

| Item | Exact command | Start–end UTC | Host load before → after | Result |
|---|---|---|---|---|
| R2 | `node --test .pi/extensions/subagent/test/git-checkpoint.test.ts .pi/extensions/subagent/test/orchestrator-delegation.test.ts` | 16:45:55–16:46:08 | `0.56 0.93 2.14 1/539 2489157` → `1.11 1.04 2.15 1/541 2490843` | exit 0; tests 237, pass 237, fail 0, cancelled 0, skipped 0, todo 0; `duration_ms 13178.958601` |
| R3 | `env -i PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" HOME="$HOME" LANG=C.UTF-8 node --test .pi/extensions/subagent/test/web-search.test.ts` | 16:46:11–16:46:14 | `1.11 1.04 2.15 1/539 2490886` → `1.18 1.05 2.15 1/539 2490949` | exit 0; tests 237, pass 237, fail 0, cancelled 0, skipped 0, todo 0; `duration_ms 2614.233156`; real-timer smoke `301.124453 ms` (within 300ms + 120ms tolerance) |
| R4 | `node --test tools/quality-gate.test.mjs` | 16:46:18–16:46:42 | `1.08 1.04 2.14 2/539 2491062` → `0.92 1.00 2.10 1/542 2494409` | exit 0; tests 54, pass 54, fail 0, cancelled 0, skipped 0, todo 0; `duration_ms 24142.429006` |
| R5 | `node --test .pi/extensions/subagent/test/onboarding-*.test.ts .pi/extensions/subagent/test/extension-load.test.ts` | 16:46:47–16:47:16 | `0.92 1.00 2.10 1/542 2494534` → `1.88 1.21 2.13 1/542 2508739` | exit 0; tests 149 (100 onboarding + 49 extension-load), pass 149, fail 0, cancelled 0, skipped 0, todo 0; `duration_ms 28766.408467` |
| R6 unit | `node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts` | 16:47:34–16:47:45 | `1.42 1.15 2.09 1/544 2509098` → `1.35 1.14 2.08 1/542 2511219` | exit 0; tests 75, pass 75, fail 0, cancelled 0, skipped 0, todo 0; `duration_ms 11354.520476` |

- **R2:** focused tests include combined `rev-parse` launch count (6 total / 3 `rev-parse`), duplicate/restore, failed shadow-write cleanup, linked-worktree index, and branch-switch evidence cases. Prior paired profiling/semantic parity remains linked at [wave1-03](2026-12-28-wave-1-foundations-03-verify-checkpoint-exit-evidence.md); `.pi/extensions/git-checkpoint.ts` has no diff between `05728ad` and `83f29db`, so the linked profiler/parity evidence applies to the same file bytes (no persistent cache, no new launch owner).
- **R3:** offline sanitized environment (no live provider credentials/proxy env); timeout/provider/redirect/configuration tests all pass, including controlled-clock coverage and the real-timer smoke above. Implementation linked at [wave1-04](2026-12-28-wave-1-foundations-04-verify-http-deadline-exit-evidence.md); `.pi/extensions/web-search.ts` has no diff between `05728ad` and `83f29db`.
- **R4:** 54 tests pass including all five executed-test contract cases (missing/partial counts fail closed, all-skipped fails, mixed executed/skipped/todo passes, positive fail/cancelled fails on exit 0, cached/legacy/incomplete receipt rejection and `--no-cache` re-enforcement, non-opt-in compatibility). `node tools/quality-gate.mjs --list` exit `0` (`lint` 4 steps, `full_test`/`final_gate` 5 count-bearing steps plus lint; timeouts unchanged: `self-test 240`, `pi-subagent-tests 240`, `worker-startup-smoke 180`). Timeout explanation/decision and historical timed runs remain linked at [wave1-05](2026-12-28-wave-1-foundations-05-reconcile-executed-test-contract.md) and [wave1-06](2026-12-28-wave-1-foundations-06-measure-quality-gate-timeout.md); this R7 run retained the timeout decision and measured `pi-subagent-tests` at 235.574s on HEAD.
- **R5:** integrated onboarding suite and extension load pass. Additional isolated checks: `bash -n scripts/bootstrap.sh` exit `0`; `HOME=<tmp>/home PI_CODING_AGENT_DIR=<tmp>/agent PI_OFFLINE=1 bash scripts/bootstrap.sh --check --json` exit `0` with valid JSON and 0 files written under the isolated temp root (no real profile writes); `package.json` contains `.pi/extensions/onboarding/index.ts` once and 11 total extensions. Native isolated TUI journey, bootstrap smoke matrix, and shared-file reconciliation remain linked at [wave1-07](2026-12-28-wave-1-foundations-07-integrate-onboarding.md).
- **R6 token-free preflight:** `node tools/bench/run.mjs --list` exit `0` (14 tasks listed plus `models` line). Clean fixture: local clone `git clone --quiet /home/ubuntu/advanced-harness-engineering /tmp/w1-10-clean-fixture` (fixture HEAD `83f29db4e27bf1db700305894aaa5be300d2cc74`, `git status --short` 0 lines), then `node tools/bench/run.mjs --state vanilla --vanilla --tasks head-hash --models fast-model --dry-run --repo /tmp/w1-10-clean-fixture` → exit `0`, output `vanilla fast-model head-hash /tmp/w1-10-clean-fixture` / `1 cell(s)`. Dirty refusal on the same disposable clone after appending `# dirty fixture probe` to `README.md`: same dry-run → exit `1`, `bench: 1 task repo(s) cannot run, so no cell was started: head-hash: /tmp/w1-10-clean-fixture is dirty (M README.md)...`; fixture removed afterward, no worktree dirtied. Start/end 16:47:29Z–16:47:30Z, load `1.54 1.17 2.10 1/542 2508978` → `1.54 1.17 2.10 1/542 2509019`. No live model/network/token requests.

### Explicit deferrals and R7 exemptions

- **P0 deferrals:** none. All integrated nondeferred P0 items R1–R5 meet their exits on `feature/wave1-foundations` at `83f29db`; no P0 item is unrecorded or deferred.
- **Paired baseline/changed benchmark revisions (exempt):** the preserved offline paired artifact (`tools/bench/results/offline/paired-first-request.json`) and protocol in `tools/bench/offline-paired.mjs` are pinned to fixture ref `05728ad` from [wave1-08](2026-12-28-wave-1-foundations-08-prepare-vanilla-bench-baseline.md); that paired baseline revision is explicitly exempt from the same-HEAD requirement. Token-free candidate checks (`--list`, clean-fixture `--dry-run`, bench unit tests) ran on `83f29db`. No efficiency comparison or acceptance claim is made from the offline first-request measurement.
- **Blocked P1 live `BENCH-01` run (exempt):** [wave1-09](2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md) is blocked pending explicit recorded live spend authorization; no live model call, token spend, or network request was made in this pass. It is P1 preparatory, is not in the P0 dependency chain or same-HEAD requirement, and `ROADMAP.md` keeps `BENCH-01` open.

### Limitations

- No live provider/model/network requests or credentials were used; representative R6 task acceptance/live baseline results remain deferred to wave1-09 and no efficiency claim is made. `BENCH-01` remains open/in progress.
- The integrated gate's `pi-subagent-tests` ran at 235.574s under the 240s timeout on a shared 2-CPU host; timing is load-sensitive and margin is narrow (~4.4s), consistent with wave1-06's decision. `pi-subagent-tests` stdout was truncated in the JSON output (`diagnosticsComplete=false`), though parsed counts were complete and the check passed.
- R7 reran focused tests and token-free R6 checks on HEAD; it did not rerun the R2 paired profiler, R3 external controlled-clock script, R5 native TUI journey, or R6 offline stub measurement. Those prior observations are linked to wave1-03/04/06/07/08 and are supported by unchanged production code where applicable (the R5 integrated onboarding tree is verified by the HEAD focused suite and isolated bootstrap check).
- The final evidence edits in this ticket and `ROADMAP.md` are intentionally uncommitted, so the tested HEAD `83f29db` and gate tree hash remain unchanged.
