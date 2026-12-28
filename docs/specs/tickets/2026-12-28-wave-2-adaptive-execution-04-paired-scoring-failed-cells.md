---
id: "wave2-04"
status: done
blocked-by: []
---

# wave2-04: Enforce paired scoring and retain failed benchmark cells

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R3
**Blocked by:** None
**Status:** done
**Conflict group:** bench summarize/scoring and tests (serialize with wave2-03/14/16)

## Scope
Strengthen `tools/bench` paired comparison so identical models, clean snapshots, prompts, permissions, acceptance checks, and recorded host load are required per cell. Record acceptance first and efficiency only among accepted outcomes; record acceptance pass rate, wall time (median/p95), fresh/cached/output tokens, monetary cost, worker launches, tool calls, human interventions, rework, and host load; retain every failed/timeout/blocked cell and reject missing cells in a claimed comparison. Independent offline work.

## Exclusions
No live spend/credentials/network; no hiding failures/timeouts/regressions; no mismatched arms; no post-hoc task/check changes; no threshold from the spec treated as a commitment (proposed directional only); no new benchmark platform beyond `tools/bench`.

## Acceptance criteria
- [x] `summarize --compare` reports acceptance first, then efficiency only among accepted cells, and lists the required metrics per cell including host load.
- [x] Failed/timeout/blocked cells are retained and missing changed cells fail a claimed comparison; paired-protocol mismatches are flagged.

## Failure conditions
- Omitting cells/categories/metrics, hiding failures/timeouts, comparing mismatched protocols, comparing efficiency before acceptance, promoting proposed thresholds to commitments, or claiming live results without authorization.

## Validation
```sh
node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts tools/bench/skills.test.mjs
node tools/bench/summarize.mjs --compare baseline changed
```
Manual: inspect synthetic offline results containing pass, fail, timeout, blocked, and missing cells; verify retention, mismatch flagging, and acceptance-first ordering with no live calls.

## Evidence
Recorded at implementation revision `2eddc70277cb3e34ec9eb457c10a18e42d349944` (branch `w2-bench`, base `b50c9da`), Node `v24.22.2`, Pi `1.12.0`, git `2.43.0`, host load `1.15 1.24 1.12` on 2 vCPUs. Offline synthetic results only; no live model/provider call, token spend, or live result cell was created.

- **Runner recording:** `tools/bench/run.mjs` now records per-cell `protocol` metadata (`model`, `arm`, `runner`, clean snapshot commit/tree hash/cleanliness, prompt SHA-256, acceptance-check SHA-256, permission flags, config, host load before/after) plus top-level `host`, `humanInterventions`, `rework`, and metric token breakdown (`freshTokens`, `cachedTokens`, `outputTokens`) in addition to wall time, total tokens, cost, worker launches, and tool calls.
- **Comparison scoring:** `tools/bench/summarize.mjs --compare` now prints `## Acceptance (reported first)` before `## Efficiency (accepted cells only)`. It reports acceptance pass rates with every cell retained in the denominator, per-cell failed/timeout/blocked statuses, protocol mismatch details, and efficiency medians/p95 only over accepted outcomes (wall time, fresh/cached/output/total tokens, cost, worker launches, tool calls, human interventions, rework) with per-cell host load. Missing cells in either direction, regressions, and paired-protocol mismatches (model, arm, runner, snapshot, prompt/check hashes, permissions, missing/incomparable host load) fail the comparison gate. Proposed assessment thresholds remain directional only and are not enforced.
- **Commands and results:**
  - `node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts tools/bench/skills.test.mjs` — exit 0, 94 tests pass, 0 fail, ~13.5s. Includes synthetic offline pass/fail/timeout/blocked results verifying retention and acceptance-first ordering, efficiency exclusion of non-accepted outcomes, missing changed/baseline cells failing the comparison, regression and protocol-mismatch flags, and paired runner protocol/host recording through a zero-token stub `pi`.
  - `node tools/bench/run.mjs --state offline --models fast-model --dry-run --out /tmp/w2-bench-dry-run` — exit 0, 26 cells resolved with no model spawn (fixture materialization/preflight; no live calls).
- **Limitations:** Tests use synthetic offline result cells; no authorized live baseline/candidate cells exist, so no acceptance or efficiency result/threshold claim is made. The token breakdown is derived from recorded usage fields (`fresh=input`, `cached=cacheRead`, `output=output`); `humanInterventions`/`rework` default to 0 for unattended automated cells unless a result producer supplies values. Host load is recorded per cell and compared by CPU count presence; exact load averages are displayed rather than required to be equal. `BENCH-01` remains blocked pending wave1-09 authorization.
