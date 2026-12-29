---
id: "wave2-03"
status: done
blocked-by: []
---

# wave2-03: Add reproducible benchmark fixtures covering all 12 BENCH-02 categories

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R3
**Blocked by:** None
**Status:** done
**Conflict group:** bench tasks/fixtures (serialize with wave2-04/14)

## Scope
Add committed clean reproducible tasks and fixtures covering all 12 `BENCH-02` categories — explanation, typo, single-file bug, regression test, cross-file change, refactor, diagnosis, multi-ticket feature, review, resume, onboarding, and large-repository work — each with a prompt, acceptance check, clean snapshot/tree hash, and deterministic metadata following the everyday assessment. Independent offline work; resolve the legacy 14-task coverage gap.

## Exclusions
No live runs/tokens/network/credentials; no post-hoc check changes to pass; no unapproved proposed sample count as a commitment; no new benchmark platform or schema beyond `tools/bench`; no claiming acceptance or efficiency from offline work alone.

## Acceptance criteria
- [x] Task catalog explicitly maps all 12 categories to committed tasks/fixtures with acceptance checks, prompts, and reproducible clean snapshots; no category is missing.
- [x] `--list` shows every task; clean-clone `--dry-run` resolves each fixture without spend; dirty fixtures are refused; protocol, versions, and limitations are recorded.

## Failure conditions
- Any missing/unmapped category, non-reproducible or dirty fixture, altered checks to pass, hidden failure, or live spend/acceptance claim.

## Validation
```sh
node tools/bench/run.mjs --list
node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts tools/bench/skills.test.mjs
```
Manual: inspect committed task JSON for 12-category coverage and acceptance checks; run clean-clone `--dry-run` per task without spend; record commands and limitations.

## Evidence
Recorded at implementation revision `2eddc70277cb3e34ec9eb457c10a18e42d349944` (branch `w2-bench`, base `b50c9da`), Node `v24.22.2`, Pi `1.12.0`, git `2.43.0`, host load `1.15 1.24 1.12` on 2 vCPUs. Offline only: no live model/provider call, credential, token spend, or live result cell was created.

- **Catalogue and revision:** `tools/bench/catalog.json` maps all 12 `BENCH-02` categories one-to-one to committed tasks (`explanation`, `typo`, `single-file-bug`, `regression-test`, `cross-file-change`, `refactor`, `diagnosis`, `multi-ticket-feature`, `review`, `resume`, `onboarding`, `large-repository-work`), each with a prompt, independent acceptance check, fixture, and clean snapshot tree hash. `tools/bench/fixtures/manifest.json` records each fixture source (`tools/bench/fixtures/<name>/` or clean archive of pinned commit `b50c9da`) and expected Git tree hash; all 12 category tasks also carry `category`, `fixture`, and `snapshotTreeHash`. The 14 legacy tasks remain; fixture-backed legacy tasks now use the same manifest (`bench-fixture`, `bench-tdd-baseline`), total 26 tasks.
- **Commands and results:**
  - `node tools/bench/run.mjs --list` — exit 0, 26 tasks listed with resolved repo, timeout, category, and snapshot tree hash.
  - `node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts tools/bench/skills.test.mjs` — exit 0, 94 tests pass, 0 fail, ~13.5s. Covering catalog coverage/tree-hash consistency, `--list` metadata, fixture materialization from committed source in a clean working state (after removing the materialized fixture directory), dirty-fixture refusal, and no-spend dry-run.
  - `node tools/bench/run.mjs --state offline --models fast-model --dry-run --out /tmp/w2-bench-dry-run` after removing all materialized fixture directories — exit 0, 26 cells resolved, no model spawn; fixtures materialized as clean standalone Git repos and archive tree hash matched `bd3d066832551293b7de7650367e6c7015bcdbaa`.
  - Initial-check sanity check over the 12 category fixtures — all 12 acceptance checks failed on the clean snapshot (no vacuous checks).
- **Fixtures/checks:** Each category task has a task-specific fixture and non-vacuous check (answer-content checks for explanation/diagnosis/review/large-repository-work; `command` checks with independent assertions for typo/single-file-bug/regression-test/cross-file-change/refactor/multi-ticket-feature/resume/onboarding). Mutating tasks use `isolatedWorktree: true`; checks were not altered to pass. Protocol, observed versions, and limitations are recorded in `tools/bench/catalog.json` and `tools/bench/README.md`.
- **Limitations:** Offline fixture validation does not measure live model acceptance or efficiency; live runs remain blocked by wave1-09 (no recorded live-spend authorization). The two legacy `devc-*` tasks require the host `devc` CLI and remain outside the `BENCH-02` category catalog. Category fixtures are small deterministic acceptance fixtures, not a substitute for authorized representative live task evidence. Materialized fixture repos are gitignored under `.worktrees/` and rebuilt/verified from committed metadata.
