---
id: "wave2-03"
status: ready
blocked-by: []
---

# wave2-03: Add reproducible benchmark fixtures covering all 12 BENCH-02 categories

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R3
**Blocked by:** None
**Status:** ready
**Conflict group:** bench tasks/fixtures (serialize with wave2-04/14)

## Scope
Add committed clean reproducible tasks and fixtures covering all 12 `BENCH-02` categories — explanation, typo, single-file bug, regression test, cross-file change, refactor, diagnosis, multi-ticket feature, review, resume, onboarding, and large-repository work — each with a prompt, acceptance check, clean snapshot/tree hash, and deterministic metadata following the everyday assessment. Independent offline work; resolve the legacy 14-task coverage gap.

## Exclusions
No live runs/tokens/network/credentials; no post-hoc check changes to pass; no unapproved proposed sample count as a commitment; no new benchmark platform or schema beyond `tools/bench`; no claiming acceptance or efficiency from offline work alone.

## Acceptance criteria
- [ ] Task catalog explicitly maps all 12 categories to committed tasks/fixtures with acceptance checks, prompts, and reproducible clean snapshots; no category is missing.
- [ ] `--list` shows every task; clean-clone `--dry-run` resolves each fixture without spend; dirty fixtures are refused; protocol, versions, and limitations are recorded.

## Failure conditions
- Any missing/unmapped category, non-reproducible or dirty fixture, altered checks to pass, hidden failure, or live spend/acceptance claim.

## Validation
```sh
node tools/bench/run.mjs --list
node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts tools/bench/skills.test.mjs
```
Manual: inspect committed task JSON for 12-category coverage and acceptance checks; run clean-clone `--dry-run` per task without spend; record commands and limitations.

## Evidence
_Pending — record revision, commands, coverage mapping, results, and limitations._
