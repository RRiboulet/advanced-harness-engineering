---
id: "wave2-04"
status: ready
blocked-by: []
---

# wave2-04: Enforce paired scoring and retain failed benchmark cells

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R3
**Blocked by:** None
**Status:** ready
**Conflict group:** bench summarize/scoring and tests (serialize with wave2-03/14/16)

## Scope
Strengthen `tools/bench` paired comparison so identical models, clean snapshots, prompts, permissions, acceptance checks, and recorded host load are required per cell. Record acceptance first and efficiency only among accepted outcomes; record acceptance pass rate, wall time (median/p95), fresh/cached/output tokens, monetary cost, worker launches, tool calls, human interventions, rework, and host load; retain every failed/timeout/blocked cell and reject missing cells in a claimed comparison. Independent offline work.

## Exclusions
No live spend/credentials/network; no hiding failures/timeouts/regressions; no mismatched arms; no post-hoc task/check changes; no threshold from the spec treated as a commitment (proposed directional only); no new benchmark platform beyond `tools/bench`.

## Acceptance criteria
- [ ] `summarize --compare` reports acceptance first, then efficiency only among accepted cells, and lists the required metrics per cell including host load.
- [ ] Failed/timeout/blocked cells are retained and missing changed cells fail a claimed comparison; paired-protocol mismatches are flagged.

## Failure conditions
- Omitting cells/categories/metrics, hiding failures/timeouts, comparing mismatched protocols, comparing efficiency before acceptance, promoting proposed thresholds to commitments, or claiming live results without authorization.

## Validation
```sh
node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts tools/bench/skills.test.mjs
node tools/bench/summarize.mjs --compare baseline changed
```
Manual: inspect synthetic offline results containing pass, fail, timeout, blocked, and missing cells; verify retention, mismatch flagging, and acceptance-first ordering with no live calls.

## Evidence
_Pending — record revision, commands, synthetic fixtures/results, and limitations._
