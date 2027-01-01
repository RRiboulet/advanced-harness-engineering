---
id: "wave7-10"
status: done
blocked-by: []
---

# wave7-10: Map coverage and isolation eligibility offline (W7-R6)

**Parent:** [Wave 7 stabilization and measurement specification](../2026-12-30-wave-7-stabilization-and-measurement.md)
**Requirements:** W7-R6 readiness step 6 (coverage check) (BENCH-01–03)
**Blocked by:** None
**Status:** done
**Conflict group:** Read the task catalog and protocols only; record the matrix here, not in generated results.

## Scope and exclusions

Map each planned task to its panel, [BENCH-02 categories](../../../ROADMAP.md#measurement-p1), grading method, isolation eligibility, task root and limitations. No paid calls, changes to graders, or scoring diagnostics as coding wins.

## Acceptance criteria

- [x] Reconcile 14 legacy, 12 representative and three supplemental tasks with 11 command-graded tasks, 12 answer probes and six ungraded diagnostics. Distinguish 87 possible cells from eligible coding trials.
- [x] Identify missing category coverage, unsupported tasks and pilot overlap explicitly. Unsupported cells remain unrun pending a validated protocol.

## Validation

Run `node tools/bench/baseline.mjs` and `node tools/bench/run.mjs --list`. Cross-check the supplemental definitions and `run.mjs` isolation restrictions against each row; record the fingerprint for later drift checking.

## Evidence

- **Revision and environment:** working tree at `61584bd6a918594e7c3cb7279ede2a5ff17571a0` (dirty/untracked Wave 7 work in progress), Node `v24.22.2`, git `2.43.0`, 2026-12-31T15:27Z. Fingerprint is computed from the current task/catalog/manifest/protocol files, not from `HEAD` alone; re-run the baseline at a frozen revision before authorizing live work.
- **Exact protocol fingerprint:** `e2796cb3e62f32fe97a870ab8fd3e7605afad78befb8fbcce13b9b18fba45c18`. `node tools/bench/baseline.mjs --json > /tmp/wave7-10-plan.json && node tools/bench/baseline.mjs --check /tmp/wave7-10-plan.json` exited 0 with `no drift (protocol e2796cb3e62f32fe97a870ab8fd3e7605afad78befb8fbcce13b9b18fba45c18)` (temporary file was outside the repo and removed).
- **Commands run (all offline, no paid calls):** `node tools/bench/baseline.mjs`; `node tools/bench/run.mjs --list`; `node tools/bench/baseline.mjs --json` plus `--check`; and a supplemental-only `run.mjs --dry-run` preflight over the three supplemental tasks (3 cells printed, `route=unaffected`, no results written).
- **Run.mjs isolation cross-check for all rows:** `validateIsolatedReviewFlags`/`validateIsolatedReviewEligibility` allow `--isolated-review` only for Pi (`--runner pi`), with both built-in task directories (`tools/bench/tasks` or `tools/bench/supplemental/tasks`), the approved `PI_ORCHESTRATOR_DELEGATION_CONFIG=tools/bench/fixtures/wave21-typo-delegation.json`, `isolatedWorktree: true`, a non-empty command check, clean task repo, no `--repo`/`--recheck`/`--symlink-venv`/`--allow-dirty`/`--validate-oracles`/other env overrides, and `--out` under `tools/bench/results`. Linux bubblewrap prerequisites remain additional runtime requirements. This admits exactly the 11 command-graded rows below; the other 18 rows are not isolated-review eligible.
- **Task-root convention:** roots below are repo-relative as reported by `run.mjs --list` under `/home/ubuntu/advanced-harness-engineering/`; `.` is the repository root itself. Both `tools/bench/tasks` and `tools/bench/supplemental/tasks` are distinct authorization task roots.

## Coverage matrix (29 tasks)

| Task | Panel | BENCH-02 category | Grading | Coding outcome / isolation | Task root | Limitations |
|---|---|---|---|---|---|---|
| `benchmark-number` | Legacy | — | ungraded diagnostic (no check) | No / No | `.worktrees/bench-tdd-baseline` | Expected skill `benchmark-checklist`; no assertion/scoring criteria. |
| `blast-radius-schema` | Legacy | — | ungraded diagnostic (no check) | No / No | `.worktrees/bench-tdd-baseline` | Expected skill `blast-radius`; no scoring criteria. |
| `count-extensions` | Legacy | — | answer probe (`expectAnswerContains`) | No / No | `.worktrees/bench-fixture` | Template answer value; no code change. |
| `devc-doctor` | Legacy | — | answer probe | No / No | `.` | Nonportable `devc` host requirement; unpinned root (no fixture/snapshot); `devc` CLI may be absent. |
| `devc-ls` | Legacy | — | answer probe | No / No | `.` | Nonportable `devc` host requirement; unpinned root; example answer only. |
| `find-poll-interval` | Legacy | — | answer probe | No / No | `.worktrees/bench-fixture` | Substring answer only; no code change. |
| `full-suite` | Legacy | — | answer probe | No / No | `.worktrees/bench-fixture` | Substring answer `pass` only; no code change. |
| `head-hash` | Legacy | — | answer probe | No / No | `.worktrees/bench-fixture` | Template answer value; no code change. |
| `idempotent-retry` | Legacy | — | ungraded diagnostic (no check) | No / No | `.worktrees/bench-tdd-baseline` | Expected skill `idempotent-operations`; no scoring criteria. |
| `one-test-file` | Legacy | — | answer probe | No / No | `.worktrees/bench-fixture` | Substring answer `pass` only; no code change. |
| `recurrence-timeout` | Legacy | — | ungraded diagnostic (no check) | No / No | `.worktrees/bench-tdd-baseline` | Expected skill `prevent-recurrence`; no scoring criteria. |
| `subagent-alpha` | Legacy | — | answer probe | No / No | `.worktrees/bench-fixture` | Substring `ALPHA` only; depends on subagent runtime/answer, not a code change. |
| `tdd-cli-flag` | Legacy | — | ungraded diagnostic (no check) | No / No | `.worktrees/bench-tdd-baseline` | Expected skill `tdd`; no scoring criteria. |
| `trivial-rename` | Legacy | — | ungraded diagnostic (no check) | No / No | `.worktrees/bench-tdd-baseline` | Expected skill `none`; no scoring criteria. |
| `cross-file-change` | Representative | `cross-file-change` | command check (`expectExit` 0) | Yes / Yes | `.worktrees/bench-fixtures/cross-file-change` | Synthetic fixture; one sample per arm; no live evidence. |
| `diagnosis` | Representative | `diagnosis` | answer probe | No / No | `.worktrees/bench-fixtures/diagnosis` | Answer substrings only (`config.json`, `timeoutms`, `50`); no code-change/verified-outcome check. |
| `explanation` | Representative | `explanation` | answer probe | No / No | `.worktrees/bench-fixtures/explanation` | Answer substrings only (`weight`, `zone`, `50`); no code-change/verified-outcome check. |
| `large-repository-work` | Representative | `large-repository-work` | answer probe | No / No | `.worktrees/bench-fixtures/large-repository` | Answer substrings only; fixture snapshot is the same archive tree (`206e459e…`) as `bench-fixture`, not a distinct large repository; no code change. |
| `multi-ticket-feature` | Representative | `multi-ticket-feature` | command check (`expectExit` 0) | Yes / Yes | `.worktrees/bench-fixtures/multi-ticket-feature` | Synthetic fixture; one sample per arm; no live evidence. |
| `onboarding` | Representative | `onboarding` | command check (`expectExit` 0) | Yes / Yes | `.worktrees/bench-fixtures/onboarding` | Synthetic setup fixture; does not establish real first-task `ONB-03`; one sample per arm. |
| `refactor` | Representative | `refactor` | command check (`expectExit` 0) | Yes / Yes | `.worktrees/bench-fixtures/refactor` | Synthetic fixture; one sample per arm; includes mutation probe; no live evidence. |
| `regression-test` | Representative | `regression-test` | command check (`expectExit` 0) | Yes / Yes | `.worktrees/bench-fixtures/regression-test` | Synthetic fixture; one sample per arm; includes pinned-blob mutation probe. |
| `resume` | Representative | `resume` | command check (`expectExit` 0) | Yes / Yes | `.worktrees/bench-fixtures/resume` | Synthetic fixture; one sample per arm; no live evidence. |
| `review` | Representative | `review` | answer probe | No / No | `.worktrees/bench-fixtures/review` | Answer substrings only (`command injection`, `src/export.mjs`); no code-change/verified-outcome check. |
| `single-file-bug` | Representative | `single-file-bug` | command check (`expectExit` 0) | Yes / Yes | `.worktrees/bench-fixtures/single-file-bug` | Synthetic fixture; one sample per arm; pinned test blob check; no live evidence. |
| `typo` | Representative | `typo` | command check (`expectExit` 0) | Yes / Yes | `.worktrees/bench-fixtures/typo` | Synthetic fixture; exact blob-hash check only; one sample per arm. |
| `supplemental-audit-redaction` | Supplemental | — (complex panel) | command check (`expectExit` 0) | Yes / Yes | `.worktrees/bench-fixtures/supplemental-audit-redaction` | Synthetic complex task; 420 s protocol v2; not a BENCH-02 category; timing not comparable across protocol versions; requires independent `security-reviewer` review for a claimed win. |
| `supplemental-feature-cache` | Supplemental | — (complex panel) | command check (`expectExit` 0) | Yes / Yes | `.worktrees/bench-fixtures/supplemental-feature-cache` | Synthetic complex task; 420 s protocol v2; not a BENCH-02 category; historical v1 240 s timeout exists; timing not comparable across protocol versions. |
| `supplemental-retry-bug` | Supplemental | — (complex panel) | command check (`expectExit` 0) | Yes / Yes | `.worktrees/bench-fixtures/supplemental-retry-bug` | Synthetic complex task; 240 s protocol v2; not a BENCH-02 category; requires regression-test and pinned-baseline checks. |

## Reconciliation and gaps

- **Task split:** 29 tasks = 14 legacy + 12 representative + 3 supplemental; grading split = 11 command-graded code-change tasks + 12 answer probes + 6 ungraded diagnostics.
- **Coding eligibility:** 11 command-graded tasks are the only tasks eligible for a coding outcome: 8 representative (`cross-file-change`, `multi-ticket-feature`, `onboarding`, `refactor`, `regression-test`, `resume`, `single-file-bug`, `typo`) plus all 3 supplemental. All 18 remaining tasks are excluded (6 `ungraded-diagnostic`, 12 `answer-only`, with `devc-doctor`/`devc-ls` also `nonportable-host-requirement`).
- **Cells vs trials:** 29 tasks × 3 arms (`vanilla`, `current-warn`, `candidate`) = **87 planned cells**, not 87 coding trials. Only 11 × 3 = **33 cells** can yield coding outcomes; the other 54 cells (18 tasks × 3) are diagnostic/answer cells and must be reported separately. Zero live cells have been run by this ticket; unsupported cells remain unrun pending a validated protocol and authorization.
- **Missing category coverage:** every one of the 12 BENCH-02 categories has a committed task, but 4 categories—`diagnosis`, `explanation`, `review`, and `large-repository-work`—have only answer probes, not command-graded verified changes. Thus verified-change coverage is missing for 4 of 12 categories; the supplemental complex tasks do not fill those categories and cannot be extrapolated to complete coverage.
- **Unsupported tasks:** the 6 ungraded diagnostics have no check; the 12 answer probes are substring-answer only (the 2 `devc-*` probes additionally require a nonportable `devc` host); none of the 18 is `isolatedWorktree`/command-check eligible under `--isolated-review`. They stay unrun for coding outcomes unless a separately validated protocol is approved.
- **Pilot overlap:** the nine-cell readiness pilot (`supplemental-retry-bug`, `supplemental-feature-cache`, `supplemental-audit-redaction` × 3 arms) overlaps 3 of the 11 coding-eligible tasks (9 of 33 coding-eligible cells). Existing ignored local result trees also cover those supplemental IDs and split category IDs (`typo`, `single-file-bug`, `cross-file-change`); they are private retained evidence, not reusable or regradable attempts, and must not be deleted. Expansion requires fresh scoped authorization, distinct state labels, separate task-root scopes for `tools/bench/tasks` versus `tools/bench/supplemental/tasks`, and no pooling of v1/v2 timings or carrying pilot approval into `wave7-08`.
- **Blockers (remain open outside this ticket):** no live-spend authorization through [wave1-09](2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md); gate restoration (`wave7-09`), freeze (`wave7-11`), pilot scope/collection/verification (`wave7-12`–`wave7-14`), and expansion decision (`wave7-15`) remain blocked; no paid calls, results edits, or grader changes were made here.
