---
id: "wave2-15"
status: blocked
blocked-by: ["wave2-01", "wave2-05", "wave2-08", "wave2-09", "wave2-10", "wave2-12", "wave2-13", "wave2-14"]
---

# wave2-15: Prove integrated offline readiness and rollback on one HEAD

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R10
**Blocked by:** wave2-01, wave2-05, wave2-08, wave2-09, wave2-10, wave2-12, wave2-13, wave2-14
**Status:** blocked (focused R1–R9 checks and rollback verified on clean `0fbbc25`; `final_gate` failed at `validate-skills` on a broken relative link in wave2-13 evidence, so passing final gate on one clean HEAD is still open; no retry or timeout/concurrency change)
**Conflict group:** integration/gate/timing shared with all lanes (serialize last; no overlapping timed runs)

## Scope
Integrate accepted Wave 2 changes on one recorded branch/HEAD and verify `node tools/branch-base.mjs`, focused R1–R9 checks, and the integrated quality gate on that HEAD, recording revision/commands/results/host load/failures/limitations with no hidden failures. Document and verify rollback for every user-facing/default behavior (revert/disable/config restore with backups, no irreversible data loss). Keep token-free offline work unblocked by the R2 live-spend gate, candidates opt-in/disabled until explicit approval, Wave 1 P0s closed, and `BENCH-01` truthful. No default promotion.

## Exclusions
No live spend or requiring a paid run; no default promotion without authorized R3 evidence and explicit approval (wave2-17); no hidden failures/missing cells; no stale/multiple HEAD evidence; no missing/unsafe rollback; no reopening/weakening Wave 1 P0 or safety; no background/automation infrastructure.

## Acceptance criteria
- [ ] One integrated HEAD is recorded before/after with `branch-base`, focused R1–R9 groups, and `final_gate --no-cache` passing with load/failures/limitations recorded. (Focused/branch-base recorded; single `final_gate` failed early at `validate-skills` on a pre-existing wave2-13 evidence link; passing gate pending committed link fix and a new clean-HEAD run.)
- [x] Rollback for each user-facing/default behavior is documented and verified; R2 remains blocked without authorization; offline commands run without live credentials; defaults remain opt-in/disabled and Wave 1 P0s remain closed.

## Failure conditions
- Promoting a default/inventing approval/reopening P0; live gate blocking offline work; stale/multiple HEAD; missing/unsafe rollback; hidden failures/missing cells; or live spend.

## Validation
```sh
git rev-parse HEAD
node tools/branch-base.mjs
node tools/quality-gate.mjs --stage final_gate --no-cache
```
Manual: run focused R1–R9 test/offline groups without live credentials; inspect rollback notes/tests and default config values; verify no unexpected live cells; record HEAD before/after and host load.

## Evidence

### Integrated revision, host, and preflight

- **Tested HEAD:** `0fbbc2532be673c2ddc3665f3313ee8c8b68daca` (`HEAD^{tree}` `6c509c7fb3f6473f09f44f462c8f45db657928aa`) on `feature/wave2-adaptive`; `git status --short` was 0 lines before and after the gate and focused checks. `node tools/branch-base.mjs` exited `0`: `correct — feature/wave2-adaptive descends from origin/dev (315be72) and carries 41 commits of its own`. `git diff --check` exited `0`. No code, test, timeout, concurrency, default, or live-spend change was made. Evidence/status docs (ticket 15, blocked reasons in 16–17, and one wave2-13 relative-link typo) are edited after the tested run and left uncommitted to preserve tested HEAD.
- **Host/versions:** 2 vCPUs, Node `v24.22.2`, Pi `1.12.0`; load before the serial focused checks `0.65 1.37 2.02 3/541 2840198`. Final-gate pre-load `0.67 1.21 1.74 3/541 2871348`; post-load `0.67 1.21 1.74 1/541 2871485`. No parallel timed run or other measurement overlapped.
- **Defaults/status inspected:** `.pi/extensions/orchestrator/delegation.ts` defaults `mode: "warn"`, `adaptiveGuidance: false`, `maxEditLines: 60`, `maxEditedFilesPerTurn: 3`; all Wave 2 candidates (`PI_HARNESS_ADAPTIVE` exact `"1"` for guidance/context compaction/skill discovery/human progress/NL preferences) remain opt-in. `.agent/quality.yaml` keeps `pi-subagent-tests` and `self-test` at 240s and `require_executed_tests: true`; no timeout/concurrency edits. ROADMAP keeps Wave 1 P0s `CONS-01..04`/`ONB-01` Done, `BENCH-01` In progress, `ONB-02`/`ONB-04` Planned; no approval or default promotion.

### Serial focused R1–R9 checks on `0fbbc25`

All commands exited `0` unless noted; no full pi suite was repeated outside the gate.

| Req | Command/observation | Result |
|---|---|---|
| R1 | `node tools/quality-gate.mjs --list`; inspect `.agent/quality.yaml`; `node tools/branch-base.mjs` | 240s retained for `pi-subagent-tests`/`self-test`, `require_executed_tests: true`; branch-base correct; no timeout/concurrency edits |
| R2 | `find tools/bench/results -type f`; wave1-09 evidence read; `node tools/bench/run.mjs --list`; `node tools/bench/run.mjs --state vanilla --vanilla --tasks head-hash --models fast-model --dry-run --repo .worktrees/w1-bench` | Results only `README.md` and `offline/paired-first-request.json`; wave1-09 still `blocked` with no explicit live-spend authorization; clean dry-run resolved 1 cell at revision `0fbbc25`, clean `.worktrees/w1-bench` (0 status lines), no model spawn/live call |
| R3 | `node --test tools/bench/run.test.mjs tools/bench/offline-paired.test.mjs .pi/extensions/subagent/test/bench.test.ts tools/bench/skills.test.mjs`; dry-run `--tasks all --models offline-model` for `--arm vanilla|current-warn|candidate`; `--list` | 102 tests, 102 pass, 0 fail/cancelled/skipped/todo (`duration_ms 15951.906`, wall 16s); `--list` has 26 tasks, all 12 categories present, 3 arms; each arm dry-run exit 0 with 26 cells, `config=none` for vanilla/current-warn and `PI_HARNESS_ADAPTIVE=1` for candidate, revision `0fbbc25`; no live cells |
| R4 | `node --test tools/quality-gate.test.mjs .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/authorization/worker-guardrails.test.ts`; `node tools/quality-gate.mjs --check rule-table` | 283 tests, 283 pass, 0 fail/cancelled/skipped/todo (`duration_ms 36074.704`, wall 36s); rule-table exit 0 (`elapsed_ms 124`) |
| R5 | `node --test .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts .pi/extensions/subagent/test/uce-09-delegation-and-workflow-compatibility.test.ts .pi/extensions/subagent/test/authorization/uce-09-delegation-and-workflow-compatibility.test.ts` | 313 tests, 313 pass, 0 fail/cancelled/skipped/todo (`duration_ms 30586.128`, wall 31s); default `warn`, explicit `enforce`/`off`/direct/role behavior untouched |
| R6 | `node --test .pi/extensions/subagent/test/context-delta-delivery.test.ts .pi/extensions/subagent/test/runtime/context-delta-delivery.test.ts .pi/extensions/subagent/test/orchestrator-context-deltas.test.ts .pi/extensions/subagent/test/orchestrator-compact-snapshot.test.ts`; `node tools/bench/offline-paired.mjs --ref 1a88337 --runs 2 ...`; `node tools/bench/offline-paired.mjs --ref HEAD --runs 2 --candidate ...` | 39 tests, 39 pass, 0 fail (`duration_ms 8108.673`, wall 8s). Baseline run exit 0, `failures: []`, repeat stability stable (vanilla 13,069 B; current-warn 28,659 B). HEAD run exit 0, `failures: []`, `fixtureClean: true`, repeat stability stable for all arms (host `1.33 1.31 1.86` before / `1.85 1.42 1.89` after): vanilla `13,079 B`, current-warn `28,754 B`, candidate `24,307 B` (`-4,447 B`, `-15.46%` vs current-warn; system `15,980 -> 13,503` chars; tools `9/9,199 B -> 7/7,420 B`; delta `2,945 -> 2,828`; distinct system/tool hashes). Default remains unchanged with flag off; candidate is opt-in/reversible. (`--ref 1a88337 --candidate` also exited 0 but pinned old fixture code so was not used as candidate evidence.) |
| R7 | `node --test .pi/extensions/subagent/test/uce-11-skill-selection.test.ts .pi/extensions/subagent/test/uce-11-skill-mounting.test.ts .pi/extensions/subagent/test/uce-12-workflow-skill-activation.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/authorization/worker-guardrails.test.ts` | 54 tests, 54 pass, 0 fail (`duration_ms 10427.828`, wall 11s); both wave2-09 regression tests passed; locks/relock/history-no-authority/structured denial preserved, no silent unlock |
| R8 | `node --test .pi/extensions/subagent/test/presentation/*.test.ts .pi/extensions/subagent/test/orchestrator-redaction-review.test.ts .pi/extensions/subagent/test/rpc/rpc-stream-redaction.test.ts .pi/extensions/subagent/test/orchestrator-compact-snapshot.test.ts .pi/extensions/subagent/test/onboarding-flow.test.ts` | 231 tests, 7 suites, 231 pass, 0 fail (`duration_ms 31127.672`, wall 31s) |
| R9 | `node --test .pi/extensions/subagent/test/onboarding-flow.test.ts .pi/extensions/subagent/test/onboarding-config.test.ts .pi/extensions/subagent/test/onboarding-health.test.ts .pi/extensions/subagent/test/onboarding-bootstrap.test.ts .pi/extensions/subagent/test/onboarding-startup.test.ts .pi/extensions/subagent/test/onboarding-adapters.test.ts`; isolated `bash scripts/bootstrap.sh --check --json` | 103 tests, 103 pass, 0 fail (`duration_ms 26627.387`, wall 27s); bootstrap check exit 0, stderr 0 B, isolated temp HOME 0 entries before/after (no writes), `harness.state: not-installed`, `conflicts: []`, `onboarding.exists: false` |

### Rollback observations (all opt-in/reversible; no data loss)

| User-facing/default behavior | Rollback path | Observed verification |
|---|---|---|
| Adaptive model-judged guidance (`wave2-06`, R5) | Unset/remove `PI_HARNESS_ADAPTIVE=1`; default stays `mode: warn`, `adaptiveGuidance: false`; or revert `ee5fbfc` | R5 tests pin default/candidate cache-stable sections and unchanged `warn`/`enforce`/`off`/direct/roles; R6 HEAD run shows flag-off `warn` 28,754 B vs flag-on candidate 24,307 B, restoring default by unsetting flag; no config write |
| Adaptive context compaction/tool discovery (`wave2-08`, R6) | Unset/remove `PI_HARNESS_ADAPTIVE=1`; or revert `bef6939`; no config or session data rewritten | R6 39 tests pass; default flag-off first-request sizes/hashes unchanged from baseline; candidate compaction only with flag; offline output is deterministic and reversible |
| Adaptive skill-discovery allowance (`wave2-09`, R7) | Unset/remove flag (default fail-closed detection unchanged); or revert `d48c5ac`/`21df5d0` | R7 54 tests pass including wave2-09 broad-read-only vs locked-path/root denial, workflow-only unlock/relock, and structured `workflow-denied`; no silent unlock/pin |
| Adaptive human progress/diagnostics (`wave2-10`, R8) | Unset/remove flag; default Pi widget/inspector unchanged; or revert `c3f458c` | R8 231 tests pass including opt-in gating, redaction, bounded one-step details, `unknown` vs zero, existing widget/inspector/steer/abort/attach behavior |
| Confirmed preferences and NL proposals (`wave2-11`/`wave2-12`, R9) | Cancel/skip/no-op writes nothing; `restoreBackup` restores exact original bytes/mode; NL proposals gated by flag; or revert `efd1e57` | R9 103 tests pass including backup-failure rollback, `restoreBackup` exact bytes, no-op/cancel byte snapshots, secret-shaped refusal, and opt-in NL preview/confirm/refusal; isolated bootstrap check writes nothing |
| Candidate install route (`wave2-13`, R9) | Candidate patch remains unapplied in active tree; apply/revert with `git apply`/`git apply -R`; active README/onboarding/pi-local-setup/bootstrap unchanged | Disposable detached worktree at `0fbbc25`: `git apply --check`/`git apply`/`git diff --check`/`bash -n scripts/bootstrap.sh` exit 0, candidate `--help` wording present; isolated `bootstrap.sh --check --json` exit 0, stderr 0 B, temp HOME 0 entries, `harness.state: conflict` (linked worktree) no writes; `git apply -R` exit 0, status 0 lines; worktree removed |
| Quality-gate timeout (`wave2-01`, R1) | No timeout/concurrency change to revert; retains evidenced 240s + `require_executed_tests` | `.agent/quality.yaml`/`--list` confirm 240s and flag |
| Three-arm bench wiring (`wave2-14`, R3) | Candidate arm only opt-in via `--arm candidate`/`--candidate`/`--env PI_HARNESS_ADAPTIVE=1`; ambient env stripped; vanilla/current-warn unchanged; commits revertible | R3 tests + dry-runs show default arms `config=none` vs candidate `PI_HARNESS_ADAPTIVE=1`; no live result cells; `BENCH-01` open |

### Single final-gate run — FAILED early at `validate-skills` (no retry)

- **Command:** `timeout 650 node tools/quality-gate.mjs --stage final_gate --no-cache --json` on clean `0fbbc25`, started `2026-12-28T18:58:20Z`, finished `2026-12-28T18:58:21Z`.
- **Result:** exit `1`, external elapsed `920 ms`, wrapper `elapsedMs: 862`, `wrapperExpired: false`; `ok: false`, `complete: false`; gate `treeHash` `28cdfdfe6a156ff98bd4c84d2819e9623f807fd859cd73132b5a300f5c1c69ae`; stdout JSON 5,241 B, stderr 0 B.
- **Parsed steps/counts:** steps total 9, required 9, executed 2, cached 0, notRun 7, passed 1, failed 1, timeout 0, wrapperTimeout 0; executed/cached test counts all zero; `unknownSteps: ["syntax", "validate-skills"]`; `partialSteps: []`, `truncatedSteps: []`; `diagnosticsComplete: true`, `outputTruncated: false`.
- **Failure (reproducible):** `syntax` passed (346 ms); `validate-skills` failed exit 1 (465 ms) with `docs/specs/tickets/2026-12-28-wave-2-adaptive-execution-13-install-route-decision-candidate.md: broken link '../strategy/assessments/2026-12-27-harness-assessment.md'` (1 problem). Remaining `rule-table`, `skills-index`, `self-test`, `pi-subagent-tests`, `worker-startup-smoke`, `rule-table-tests`, `tools-tests` were `not_run` with reason `previous_failure`. `pi-subagent-tests` therefore did not execute and no timed 240s margin/suite counts were produced on this HEAD.
- **Blocker/follow-up:** failure is a pre-existing relative-link typo in ticket 13 evidence, not code. A post-gate uncommitted docs fix changes that link to `../../strategy/assessments/2026-12-27-harness-assessment.md`; after that docs-only edit, `python3 scripts/validate.py` exited 0 (`ok: 31 skills`), but the fix is outside tested HEAD and was not re-gated here (gate run was not retried; no timeout/concurrency edit). To close this ticket, commit the docs link fix on a clean HEAD and run one fresh `final_gate --no-cache` on that new HEAD, then record pass/fail counts, duration, and 240s margin/load.

### Limitations

- Single final-gate run failed before any test step; focused R1–R9 groups passed but are not a substitute for the gate's full suite/`pi-subagent-tests` execution or the narrow 240s timing margin. No timeout/cancellation/concurrency change or gate retry was made to hide the failure.
- Offline context/bench measurements are token-free localhost-stub `chars/4` heuristics only, not live tokens/cost/acceptance; no live model/provider/network call, credentials, R3 live cells, install network run, or real TUI/PTY observation was performed. `BENCH-01` stays In progress and blocked by wave1-09; no approval/default promotion was invented.
