# Wave 2.1 direct-first adaptive execution follow-up

**Status:** Docs-only follow-up contract at `e738efa`, not an implementation, ticket set, completion report, or live authorization. It extends the historical [Wave 2 specification](2026-12-28-wave-2-adaptive-execution.md) (not overwritten) under [`ROADMAP.md`](../../ROADMAP.md) `PERF-01`/`PERF-02`/`PERF-03`/`BENCH-03` and the [wave1-09 evidence](tickets/2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md). Existing dirty tickets and untracked pilot evidence are preserved.

## Objective

Make the opt-in adaptive `warn` path honestly direct-first and advisory, make skill/delegation guidance capability-aware and bounded, and make benchmark metadata and budget stops truthful for mixed/unknown usage. Complete offline work separately from a future optional, newly authorized minimal matched pilot; do not change production defaults, security, permissions, or required review.

## Verified behavior at `e738efa`

- **Pilot scope/budget:** 5 of 9 authorized cells ran: `typo` in all three arms and `single-file-bug` in vanilla/current-warn; adaptive bug and all three `cross-file-change` cells are unrun. Cumulative usage is **166,156 vs the 150,000 soft target**; the stop occurred between runs and the past authorization is exhausted. No retries, substitutions, or delegation blocks occurred (`delegationBlocks: 0`).
- **Typo outcomes:** all three `.diff` files are byte-identical. Total tokens: **3,692 vanilla**; **35,319 current-warn** (23,449 parent + 11,870 worker); **36,332 adaptive** (18,350 parent + 17,982 worker). Single-file bug: **5,723 vanilla** vs **85,090 current-warn** (2 workers, 1 recorded error); adaptive unrun.
- **Mixed models:** cell protocol records `openai-codex/gpt-6.3-astra` parents, but worker traces show `explore`/`coder` on `opencode-go/deepseek-v4.1-flash`. Parents and workers are mixed, not same-model; current cell JSON does not record per-worker provider/model, so these tokens cannot support a same-model claim.
- **Rendered prompt contradiction:** adaptive quick-fix says tiny edits can be direct, but in `warn` the adaptive section still renders the `coderEnabled` override at [delegation.ts:7049](../../.pi/extensions/orchestrator/delegation.ts) ("route edit/build via `subagent({ role: \"coder\" })`") and gating wording at [line 7067](../../.pi/extensions/orchestrator/delegation.ts) ("then direct parent editing unlocks").
- **Trace findings:** duplicate reads occur across discovery/edit turns; the parent's `implement` skill read is non-retryably denied (`workflow-denied`, user-only) in a batched `codemode` call; an `explore` worker's `node --test` is denied (`worker:role-denied shell:ordinary`) and reported blocked. Cached tokens (e.g. 16,984 warn / 13,104 adaptive typo, 37,348 warn bug) are evidence of reuse, not proof of waste.
- **Defaults:** production `mode: "warn"` and `adaptiveGuidance: false` remain unchanged; adaptive is opt-in via `PI_HARNESS_ADAPTIVE=1`. No default promotion is authorized or evidenced.

## Requirements and testable pass/fail

### R1 — Adaptive `warn` is direct-first advisory, without routing heuristics

- **Acceptance/pass:** opt-in adaptive guidance says model judgment decides; simple, known-file, typo, or QA work may proceed directly with proportional verification; complex, multi-file, ambiguous, or high-risk work should consider delegation and independent review/security based on benefit/risk. Remove warn contradictions from lines 7049/7067 (no forced coder route or unlock-gate wording when direct edits are allowed). No deterministic router, regex workflow classifier, or turn-mode authority is added. `enforce`/`off`/direct semantics, `/delegation` toggles, and mandatory safety/high-risk/review gates remain. Full **rendered-prompt** tests cover all six modes (`qa`, `debug`, `review`, `implement`, `quick-fix`, `security`) × roles (enabled/disabled) × bypass (`!direct`/not) and **late appended sections**, asserting stable output per config and absence of stale always-delegate/override phrases.
- **Failure/fail:** direct simple work still forces a worker; contradictory override/unlock text remains; a new classifier/routing heuristic or authority path appears; safety/high-risk/review checks weaken; tests only inspect fragments instead of full rendered prompts.
- **Verify:** `node --test .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts .pi/extensions/subagent/test/uce-09-delegation-and-workflow-compatibility.test.ts .pi/extensions/subagent/test/authorization/uce-09-delegation-and-workflow-compatibility.test.ts`; manually inspect rendered matrix snapshots and `formatAdaptiveDelegationSection`/`formatTurnDirective`.

### R2 — Bounded on-demand information, stable prefix, capability-aware guidance

- **Acceptance/pass:** keep the static cacheable prefix byte-identical per config across turns and move optional delegation detail to bounded on-demand output; preserve all required checks and role/tool/skill reachability. Skill guidance reflects actual capabilities: do not advise parent reads of locked user-only skills (use explicit `/skill:<name>` fallback) or read-only workers to run denied shells/tests. Minimize duplicated discovery/report turns without suppressing necessary reproduction, test, review, or security verification.
- **Failure/fail:** temporary state rewrites the stable prefix; on-demand detail is unbounded; required capability/check is hidden; guidance recommends denied actions; verification is removed to reduce turns.
- **Verify:** `node --test .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/context-delta-delivery.test.ts .pi/extensions/subagent/test/orchestrator-context-deltas.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts`; compare rendered prefix hashes across turns and inspect skill/capability guidance.

### R3 — Honest benchmark model and accounting metadata

- **Acceptance/pass:** every benchmark cell records captured **actual provider/model per parent and worker**, parent/worker token breakdown, tool-call counts, and error counts (unknown when unavailable), plus explicit mismatch flags. Mixed, missing, or unknown model cells cannot be compared or claimed as same-model; summaries mark them rather than silently including them. Metadata is sanitized for credentials/secrets and remains backwards compatible with existing v1 cells (optional additive fields; legacy reads still work).
- **Failure/fail:** protocol model alone is treated as worker model; mixed/unknown/missing cells still yield same-model claims or head-to-head comparisons; aggregate tokens hide worker/parent or error breakdowns; secrets leak; old result files fail to load.
- **Verify:** `node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts`; inspect fixtures for mixed models, unknown/missing fields, secret-like redaction, and legacy v1 loading via `tools/bench/summarize.mjs`.

### R4 — Preflight and truthful budget stops (reservations and unknowns)

- **Acceptance/pass:** before a paid cell, preflight validates recorded authorization scope/models/tasks/budget and required conditions. Budget accounting includes known parent + worker usage, pending reservations, and unknown usage; stop before starting when the reservation cannot fit or usage is unknown, recording the reason and unrun cells. Once a stop is reached, do not start additional cells; an in-flight cell that crosses a soft stop is recorded truthfully as an overrun with its flag and value, distinct from starting more cells. Soft targets remain soft stops; do not invent hard caps, approvals, or substitutions. The exhausted 150,000 pilot authorization permits no further live call.
- **Failure/fail:** live spend without a new explicit recorded authorization; starting additional cells past a soft stop (distinct from truthfully recording an in-flight overrun); starting while reservations/unknowns cannot be accounted; treating unknown as zero; claiming an invented cap or retrying/substituting.
- **Verify:** `node --test tools/bench/run.test.mjs` with offline stubs/fixtures; manually inspect preflight and budget-stop branches in `tools/bench/run.mjs` and `tools/bench/lib/events.mjs`; confirm no live command is run.

### R5 — Separate offline completion from an optional future minimal pilot

- **Acceptance/pass:** offline implementation, prompt tests, metadata/summarize fixtures, and documentation checks can complete without live spend and are recorded on a pinned revision. A future live pilot is optional and requires a **new** explicit recorded authorization before any live step; with no new recorded authorization, only offline checks may run. If authorized, use a minimal matched `typo`/small-bug paired set across all three arms with identical model, prompts, permissions, and checks, recording parent/worker model matches or mismatches, reporting the no-worker rate and total calls for direct work, judging correctness first, and exercising mandatory review offline. The past partial 5-cell pilot is not an efficiency verdict; full Wave 2/default promotion remains unapproved.
- **Failure/fail:** live calls made under the exhausted authorization; unrun cells hidden; partial/mixed cells claimed as accepted efficiency evidence; default promotion or ticket completion invented; a live pilot report omitting the no-worker rate/total calls for direct work, subordinating correctness to efficiency, or deferring mandatory review to live spend.
- **Verify:** inspect wave1-09 evidence and `tools/bench/results/pilot-*`; `git status --short`; run only token-free offline checks; require a new explicit recorded authorization before any live step, with no new recorded authorization meaning offline only.

### R6 — Unchanged defaults, safety, permissions, review, and rollback

- **Acceptance/pass:** production defaults stay `mode: "warn"` and `adaptiveGuidance: false`; policy authorization, permissions, worker ceilings, mandatory review/security, quality gates, and P0 closures are unchanged. Adaptive changes stay opt-in/reversible (`PI_HARNESS_ADAPTIVE=1`; rollback is unsetting it, reverting the commit, or restoring config backups without deleting evidence). Dirty tickets and untracked pilot files remain intact.
- **Failure/fail:** default promotion or behavior change without approval; weakened safety/permissions/review/ceilings; deleted or rewritten pilot evidence; irreversible rollout.
- **Verify:** inspect config defaults and `git diff`; `node --test .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/authorization/worker-guardrails.test.ts`; confirm rollback notes and clean revert path.

## Interfaces, constraints, non-goals

- **Interfaces:** `delegation.ts` (`adaptiveGuidance`, `formatAdaptiveDelegationSection`, `formatTurnDirective`), append-only `context-delta` stable prefix; bench runner/events/summarize cell schema and `tools/bench/results/<state>/<encoded-model>/<task>.json`; wave1-09 authorization record; existing Wave 2 spec/roadmap. No parallel stores or schema breaks.
- **Constraints this task:** docs-only; no tickets, code, commits, live calls, or test runs; preserve dirty/untracked files; offline checks only; acceptance/quality precedes efficiency, safety/verification takes precedence, unknown is never zero.
- **Non-goals:** implementing now; running the full 12-category grid; retries/substitutions; promoting defaults; new benchmark platform/schema rewrite; changing policy/permissions/worker ceilings/review gates; reopening `CONS-04` or completed Wave 1 P0s.

## Assumptions vs commitments, risks, proof/rollback, dependencies

- **Assumptions (observed, revisitable):** the 5-cell pilot used mixed worker models and incomplete metadata; cached tokens indicate reuse, not waste; duplicate discovery and blocked skill/test attempts explain some turns; 166,156 tokens exceeds the soft target. **Commitments:** R1–R6 behaviors, full rendered-prompt coverage including late sections, bounded on-demand info with stable prefix/required checks, capability-aware guidance, honest unknown/mismatch handling, sanitized backwards-compatible metadata, preflight/budget accounting without invented caps, offline/live separation, unchanged defaults/safety, and rollback.
- **Risks:** mixed-model confound, cache-read misinterpretation as waste, prompt wording versus cache stability tradeoffs, schema compatibility, reserved/unknown budget ambiguity, and accidental default or authorization drift.
- **Proof:** focused offline tests above, full rendered-prompt matrix, legacy/mixed/unknown bench fixtures, `node tools/bench/run.mjs --list`, manual prompt/trace inspection, and recorded revision/results; no live cells. **Rollback:** unset `PI_HARNESS_ADAPTIVE`, revert code/docs commit, restore config backup; pilot evidence stays immutable.
- **Dependencies:** [Wave 2 spec](2026-12-28-wave-2-adaptive-execution.md), [`ROADMAP.md`](../../ROADMAP.md) `PERF-01`/`PERF-02`/`PERF-03`/`BENCH-03`, [wave1-09](tickets/2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md), `delegation.ts` at `e738efa`, `tools/bench/{run,summarize}.mjs` and tests, and unaffected Wave 2 ticket owners (06, 14, 16, 17).
