---
id: "wave21-03"
status: done
blocked-by: []
---

# wave21-03: Record sanitized actual parent/worker benchmark metadata in v1 cells

**Parent:** [Wave 2.1 direct-first adaptive execution specification](../2026-12-28-wave-2-1-direct-first-execution.md)
**Requirements:** R3
**Blocked by:** None
**Status:** done
**Conflict group:** shared tools/bench cell schema/events/runner/tests and fixtures (serialize with wave21-04/05/06/07; independent of prompt work)

## Scope
Extend the existing Wave 2 bench wiring from [wave2-14](2026-12-28-wave-2-adaptive-execution-14-offline-three-arm-benchmark-wiring.md) so every new benchmark cell records captured **actual provider/model per parent and worker**, parent/worker token breakdown, tool-call counts, and error counts (using explicit unknown when unavailable), plus explicit model mismatch flags. Protocol-declared model alone must never stand in for worker model. Mixed, missing, or unknown model cells are marked as such. Metadata is sanitized for credentials/secrets before writing. Changes are optional additive fields compatible with existing v1 cells and legacy reads; no schema rewrite, no parallel store, and no modifying or deleting historical pilot/result evidence.

## Exclusions
No treating protocol model alone as worker model; no silently comparing mixed/unknown/missing cells; no aggregate-only tokens hiding parent/worker or error breakdowns; no credential/secret leakage; no breaking existing v1 cell loads; no rewriting historical result files; no live model/provider/network calls or default changes.

## Acceptance criteria
- [x] New cells record actual captured provider/model for parent and each worker, parent/worker token breakdown, tool-call counts, error counts (unknown when unavailable), and explicit mismatch flags; mixed/missing/unknown cells carry observable markers and secret-like fixtures are redacted.
- [x] Existing legacy v1 result files still load and summarize through the existing schema/summarize path; additive fields remain backwards compatible and no historical results are rewritten.

## Failure conditions
- Protocol model alone is recorded or treated as worker model.
- Mixed, missing, or unknown model cells still yield same-model claims or head-to-head comparisons.
- Aggregate tokens hide parent/worker or error breakdowns, secrets leak into cell metadata, or legacy v1 result files fail to load.
- Live spend or historical result rewriting occurs.

## Validation
```sh
node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts
```
Manual: inspect offline fixtures for mixed models, unknown/missing worker fields, and secret-like redaction; load a legacy v1 fixture via `node tools/bench/summarize.mjs --state <fixture-state> --results-dir <fixture-dir>` and inspect its output; verify no new live cells and no historical result edits.

## Evidence
### wave21-03 implementation evidence

- **Tested revision:** `e738efa` current checkout with uncommitted wave21-03/04 changes (no branch switch, no commit, no live/provider call, no historical result/pilot edits; pre-existing dirty tickets preserved).
- **Changed files:** `tools/bench/lib/events.mjs`, `tools/bench/run.mjs`, `tools/bench/summarize.mjs`, `tools/bench/run.test.mjs`, `tools/bench/README.md`, `.pi/extensions/subagent/test/bench.test.ts`, `tools/bench/fixtures/accounting/` (new offline fixture results + README); evidence appended to tickets 03/04.
- **Schema (additive, optional):** top-level `accounting` (`version: 1`) with `protocolModel`, `captureComplete`, `expectedWorkers`, `missingWorkers`, `workerCountMismatch`, `parent` (actual provider/model/identity, token breakdown with `known`, tool calls, errors), `workers[]` (child-session/parent-usage/missing source, actual provider/model, token breakdown, tool calls, errors, malformed/truncated/missing flags), `tokens` (`known`, parent/workers/total, observed totals, `unknownReasons`), `toolCalls`, `errors`, and `models` (`status`, `verified`, identities, `mismatchFlags`). Protocol model is never used as a worker identity. Exported `totalUsageSignal(cellOrAccounting)` gives wave21-06 a reusable `{known,totalTokens,unknownReasons}` unknown-vs-known signal; legacy cells report `known:false` rather than guessing from aggregate tokens.
- **Test-first red:** new `wave21-03` tests initially failed on missing exchanges/accounting and missing fixture results; after implementation focused tests passed.
- **Offline fixtures/tests cover:** actual child session path (`subagents/<parent>/<run>/session/*.jsonl`) capture of worker provider/model/tokens/tool calls/errors; matching parent/worker; mixed worker mismatch (`worker-vs-parent-mismatch`); missing worker session (`missingSession`, model `null`, tokens unknown, total `null`, no protocol substitution); malformed/truncated worker (`tokensKnown:false`, tool/error counts `null`, status `unknown`); unknown parent model; parent-usage fallback; redaction of env secret and secret-like `sk-…` strings to `[REDACTED]`; legacy v1 read (`legacy-missing`); no-worker direct capture verified only from captured parent + captured spawn count.
- **Commands/verification:** `node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts` -> exit `0`, 91 tests, 91 pass, 0 fail. `node tools/bench/summarize.mjs --state legacy-current-warn --results-dir tools/bench/fixtures/accounting/results --out /tmp/wave21-legacy.json` -> exit `0`, legacy v1 cell loaded/summarized with `legacy-missing (legacy-missing-accounting)`. `node tools/bench/run.mjs --list` -> exit `0`. `git diff --check` clean. Read-only sanity check against existing pilot session traces captured the actual mixed worker `opencode-go/deepseek-v4.1-flash` vs parent `openai-codex/gpt-6.3-astra` and reproduced pilot parent+worker totals (e.g. 35,319 / 36,332 / 85,090) without modifying any pilot file.
- **Limitations:** actual parent/worker model capture relies on pi session/message `provider`/`model`/`model_change`/`usage` fields and child session paths; other runners lack captured provider/model and are marked unknown; parent-usage-only fallback leaves worker tool calls/errors unknown; legacy cells have no accounting and are marked `legacy-missing`; redaction is exact-env-value plus conservative secret-like patterns, not a general DLP system. No live spend, default change, or full quality gate run.

### wave21-03 review finding 4 correction evidence

- **Tested revision:** `e738efa` current checkout with uncommitted review correction changes; no commit, no live/provider/network call, no historical pilot/result edits, no default changes. Owned files in this correction: `tools/bench/lib/events.mjs`, `.pi/extensions/subagent/test/bench.test.ts`, and this ticket evidence; `tools/bench/run.mjs`/`run.test.mjs` changes remain owned by the other worker.
- **Correction:** worker capture now records `captureComplete`, `captureIssues`, and `parentTraceAvailable`. Missing/unreadable/empty parent traces, missing parent session id, unavailable/unreadable agent dirs, subagent/session directory read errors, missing run session dirs, empty run session dirs, unreadable child JSONL files, and malformed/truncated child traces add explicit issues (and missing placeholders for unreadable/absent worker sessions). `buildCellAccounting` requires proven worker capture before treating zero workers as known: a complete parent trace + readable agent dir + no child runs + complete stdout is a proven zero-worker direct run; unavailable traces fail closed as `tokens.known:false`, `tokens.total:null`, `capture-incomplete`/`usage-unknown`, and `totalUsageSignal` `{known:false,totalTokens:null,unknownReasons:[...]}`. Merge preserves capture completeness across agent dirs.
- **Nullable metadata:** `observedParentTokens`/`observedWorkerTokens` and per-worker `observedTotalTokens` are now numbers only when actually observed and `null` when unknown (never `0` substituting for unknown, except legitimate zero workers / observed zero). Partial malformed/truncated worker observed totals remain numbers (e.g. `9`) while known total stays `null`. Parent unknown usage observed total is `null`. `totalUsageSignal` contract `{known,totalTokens,unknownReasons}` unchanged.
- **Tests added/updated:** synthetic offline cases in `.pi/extensions/subagent/test/bench.test.ts` cover unknown (missing parent trace, missing session id, missing agent dir, parent read error, missing/unreadable run sessions, unreadable child JSONL, unknown parent usage), zero (proven zero-worker direct run with complete trace), complete (matched parent/worker verification with observed totals), partial (malformed/truncated worker observed total preserved, known false), and capture merge propagation.
- **Commands/verification:** `node --test .pi/extensions/subagent/test/bench.test.ts` -> exit `0`, 29 tests, 29 pass, 0 fail. `node --test tools/bench/run.test.mjs` -> 73 pass, 3 fail; the 3 failures are existing wave21-05/06 budget tests whose bare pi stub writes no parent session trace, so they now correctly fail closed as `usage-unknown` under finding 4 and need their stub fixture updated by the `run.test.mjs` owner. `node tools/bench/summarize.mjs --state legacy-current-warn --results-dir tools/bench/fixtures/accounting/results --out /tmp/wave21-f4-legacy.json` -> exit `0`; `git diff --check -- tools/bench/lib/events.mjs .pi/extensions/subagent/test/bench.test.ts docs/specs/tickets/2026-12-28-wave-2-1-direct-first-execution-03-benchmark-actual-model-accounting-metadata.md` clean.
- **Limitations:** capture completeness can only prove what is visible in the parent session dir and provided agent dirs; if pi writes child sessions into an unlisted agent directory, events.mjs cannot see that missed directory unless the runner passes capture proof/that dir. Synthetic `subagentAccounting` objects with no explicit `captureComplete` metadata (e.g. non-pi runner branch) retain the legacy proven-zero behavior for backwards compatibility; pi collection always sets explicit capture metadata. Parent-usage-only fallback is treated as incomplete capture (unknown tokens) to fail closed. No full quality gate, no commits, no live cells.

### Metadata reconciliation (today; historical sections above retained)

- Historical evidence above was recorded on the `e738efa` working tree and is preserved unchanged; the code landed in `033b220` and later HEAD `e406eb5`. The earlier finding-4 checkpoint (`73 pass, 3 fail` from the bare pi stub writing no parent trace) was subsequently resolved by the `run.test.mjs` owner's stub fixture update.
- Current focused verification on today's working tree: `node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts` -> exit `0`, 135 tests (`run.test.mjs` 92 + `bench.test.ts` 43), 135 pass, 0 fail/cancelled/skipped/todo.
- Body `**Status:**` reconciled from stale `ready` to `done` (frontmatter was already `done`). No historical result/pilot edits, live calls, authorization changes, or default promotion were made.
