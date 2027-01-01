---
id: "benchctl-05"
status: done
blocked-by: ["benchctl-04"]
---

# benchctl-05: Correct the demonstrated lifecycle cause and stop on uncertain usage

**Parent:** [Benchmark evidence and run control after V3](../2027-01-01-benchmark-evidence-and-run-control.md)
**Requirements:** R3 — correct the demonstrated cause, reconcile worker usage and stop on uncertainty (BENCH-01–03)
**Blocked by:** [benchctl-04](2027-01-01-benchmark-evidence-and-run-control-04-reproduce-incomplete-workers-and-real-interruption.md)
**Priority:** P0
**Status:** done — demonstrated delayed-final-write cause corrected; shared runner/envelope wiring consumes accounting fail-closed
**Conflict group:** Accounting-reader reconciliation, producer durable-publication ordering and runner stop/reservation boundary plus `.pi/extensions/subagent/test/bench.test.ts`, the affected producer lifecycle test and `tools/bench/isolated-run.test.mjs` are one-owner-at-a-time. This ticket owns sanitized accounting/reconciliation fields in the shared envelope; the authorization ledger owns spend/reservation/progress, and pause/continuation belongs to benchctl-07/08. Consume benchctl-04's regression and benchctl-03's case/envelope boundaries without editing their owner logic. Serialize shared runner/events/envelope edits with benchctl-01/03/06/07/08/10; no edits to historical results.

## Scope

Correct only the cause demonstrated by benchctl-04. If no cause was reproduced, report the gap and keep the fix open rather than implementing a speculative correction. Publish terminal evidence only after required usage and identity records are durable.

Reconcile each launched worker and resume segment exactly once by stable identity. Allow bounded synchronization only for a demonstrated publication race and never issue a new model call. Retain the existing exact, mode-matched pre-dispatch proof requirement. Preserve observed lower bounds separately from null unknown totals, and emit distinct bounded reason codes for identity versus usage failures.

On missing required evidence, unsafe isolation, route mismatch, malformed/conflicting/duplicate terminal evidence or unknown usage, block a verified win and further dispatch, including the next reservation, under the applicable stop policy. Preserve the original outcome and known usage; never retry automatically, replace the task or edit the ledger retroactively. Add only sanitized accounting/reconciliation fields to the shared versioned evidence envelope.

## Exclusions

No correction without a demonstrated cause from benchctl-04; no inference from worker ID; no new model call, provider, network request, credential use or live spend; no automatic retry, replacement task or new deadline; no retroactive ledger edit or changed reservation/spend semantics; no unsafe inference of totals from ambiguous directories/conflicting evidence; no raw sessions, prompts, sensitive paths, source or diagnostics in reports/envelopes; no pause/continuation redesign (benchctl-07/08), token/cost presentation work (benchctl-06) or scope/authorization expansion; no tracker or plan edits.

## Shared contracts

- **Cell identity and joins:** A cell is one planned attempt at a specific task, arm, model route and pinned protocol; a task group contains all scheduled arms for one task in frozen order. Bind evidence to authorization ID, existing logical cell key, plan fingerprint, fixture tree, harness revision, actual prompt and instruction digests, grader and test-manifest digests, model route, tool permissions and timeout policy. Reject inconsistent joins; never use the output label alone as identity.
- **Versioned evidence envelope and ownership:** New results use the one shared versioned evidence envelope. Preserve legacy fields and readers, explicitly distinguish absent legacy evidence from an empty successful result, and make unsupported versions ineligible for verification. Readers must not silently pool different protocols. Publish sanitized counts, stable IDs, bounded reason codes and opaque references only; never publish raw diagnostics, prompts, model sessions, sensitive paths, source or arbitrary test labels through new fields. The runner owns capture/publication and capture fields; the isolated grader owns check observations; the accounting reader owns usage reconciliation; the authorization ledger owns spend/reservation/progress; report/summarize readers consume sanctioned fields read-only. This ticket owns only sanitized accounting/reconciliation fields and never a parallel envelope or another owner's mutable state.
- **Separate outcomes and fail-closed stops:** Report execution, grader result, evidence completeness, accounting validity and verified-win eligibility separately. An ordinary failing check is a measured failure, not a retry or reason to invalidate known usage. Missing required evidence, unsafe isolation, route mismatch or unknown usage blocks a verified win and further dispatch under the applicable stop policy. Preserve the original outcome even when later verification is unavailable.
- **No scope creep or new authorization:** No default promotion, blanket live reviewer, host fallback, retroactive ledger edits, new provider, automatic retry, replacement task, model/check deadline change, live call, live-spend/allowlist/storage approval, implementation outside this ticket's ownership, or tracker/plan edit. No acceptance or efficiency claim is made from this specification or from synthetic fixtures.

## Acceptance criteria

- [x] The deterministic regression from benchctl-04 fails before correction and passes after it; the affected producer lifecycle test also passes. Only the demonstrated cause is corrected, with the cause and before/after evidence recorded without raw sessions.
- [x] A completed worker whose final write is delayed is counted once after durable completion; five real launches plus two proven refusals count five. Each launched worker and resume segment is reconciled exactly once by stable identity, with bounded synchronization for a demonstrated publication race only and no new model call.
- [x] **Uncertainty cases:** a genuinely incomplete worker among six identified workers, ambiguous empty directories, malformed index, conflicting totals, duplicate terminal evidence, wrong route, missing required evidence, unsafe isolation or unknown usage cannot become a verified total. Observed lower bounds are preserved, unknown totals stay null rather than zero, exact mode-matched pre-dispatch proof is required, and identity versus usage failures have distinct bounded reason codes.
- [x] Terminal evidence failure or uncertainty blocks verified-win eligibility and the next reservation/start under the stop policy; original outcomes and known usage are preserved with no automatic retry, replacement task or retroactive ledger edit.
- [x] New accounting/reconciliation fields use the shared versioned envelope and publish only sanitized counts, stable IDs, bounded reason codes and opaque references. Legacy fields/readers remain compatible, absent legacy evidence is distinct from an empty success, unsupported envelope versions are ineligible and readers do not pool protocols.
- [x] Synthetic sentinel scans of reports, errors, stop records and new envelope fields find no raw diagnostics, prompts, sessions, sensitive paths, source or arbitrary labels.

## Failure conditions

Any unmet criterion, speculative fix without benchctl-04 evidence, double/missed worker counting, unknown treated as zero/verified, next reservation after terminal evidence failure, raw-session leakage, retroactive ledger edit, or scope/live/authorization expansion fails the ticket.

## Validation

```sh
node --test .pi/extensions/subagent/test/bench.test.ts tools/bench/isolated-run.test.mjs
```

Then run the affected producer lifecycle test named by benchctl-04 together with the command above.

**Boundary evidence to record (offline only):** revision and dirty state, exact commands/exits/test counts, benchctl-04's failing-before result and the matching passing-after result, the documented demonstrated cause, synthetic counts showing delayed-flush-once and `5 launches + 2 proven refusals = 5`, the uncertainty rejection matrix with distinct identity/usage reason codes, and a synthetic ledger/plan check showing no next reservation on terminal evidence failure and no retroactive edit. Record preserved observed lower bounds/null unknowns and exact mode-matched pre-dispatch proof. Run a sentinel scan and record that no raw sessions or sensitive diagnostics were retained; no live calls occurred.


## Boundary evidence recorded (offline, 2027-01-01 checkout)

- **Revision / dirty state:** `3486c1a07448b0b2fe42c02811f3b816a430fe45` plus dirty working tree (pre-existing edits preserved). No commits, no live models, no real results, credentials or ledger writes.
- **Corrected finding (terminal publication fails closed):** `.pi/extensions/subagent/runtime/run-usage-capture.ts` now requires a durable child transcript whose observed usage covers the complete RPC snapshot and whose durable model identity matches the run (`run.provider`/`run.model`) before publishing complete terminal usage. A missing transcript file, missing/mismatched transcript identity, or bounded-wait usage timeout marks the reconciled usage `incomplete=true`, preserves the observed numeric lower bound, and adds a bounded reason code (`worker-transcript-missing`, `worker-transcript-identity-missing`, `worker-transcript-identity-mismatch`, `worker-transcript-usage-timeout`, `worker-transcript-usage-missing`). `recordSubagentUsage` then skips appendUsage because `isCompleteUsage` is false. Reconciliation still happens once per terminal capture; `.pi/extensions/subagent/runtime/run-settlement.ts` no longer runs a duplicate capture inside `settleRun` after `finalizeRun`/`markRunFailed` already captured once.
- **Bounded synchronization only for a demonstrated race:** Polling is enabled only when the run's matching durable identity is already present in the transcript and observed usage is still missing/lagging. Missing files and absent/mismatched identities fail closed immediately without polling. The wait is bounded by both a 750 ms `performance.now()` deadline and a 31-iteration cap using `node:timers/promises`, so a frozen `Date.now()` cannot hang; the probe with `t.mock.timers.enable({ apis: ["Date"] })` completed in ~0.78 s and returned incomplete usage with the observed lower bound.
- **Red→green on the actual producer → durable state → collector boundary:** Before the correction, `node --test tools/bench/worker-lifecycle.test.mjs` exited 1 with 3 failures (`producer fails closed when a completed worker transcript is missing`, `producer fails closed when matching transcript usage never becomes durable before the bounded wait ends`, `producer rejects a transcript whose durable model identity does not match the run`), because complete RPC usage stayed complete and was appended. After the correction the same command exited 0 with 13 pass / 0 fail; missing-file and identity-mismatch cases fail closed without waiting, timeout case fails closed after the bounded wait, each preserves the observed 40-token lower bound and produces zero `type: usage` append records and collector `tokens.known=false`/`tokens.total=null` (the independent parent 15-token total stays known).
- **Legacy fixtures aligned to the domain contract:** Updated `.pi/extensions/subagent/test/runtime/runtime-usage-reporting.test.ts` and `.pi/extensions/subagent/test/runtime/lifecycle-result.test.ts` to write durable matching transcripts plus model identity where they assert complete terminal usage; assertions now also check `incomplete=false`. Existing delayed-write, genuine-interruption, lost-terminal-event and collector uncertainty fixtures were retained.
- **Focused verification commands:**
  - `node --test .pi/extensions/subagent/test/bench.test.ts tools/bench/isolated-run.test.mjs tools/bench/worker-lifecycle.test.mjs` → exit 0, 75 pass / 0 fail.
  - `node --test .pi/extensions/subagent/test/runtime/finalize-notify.test.ts .pi/extensions/subagent/test/runtime/runtime-usage-reporting.test.ts .pi/extensions/subagent/test/runtime/runtime-usage-review-regressions.test.ts .pi/extensions/subagent/test/runtime/lifecycle-result.test.ts .pi/extensions/subagent/test/runtime/lifecycle-interrupt.test.ts .pi/extensions/subagent/test/runtime/lifecycle-failures.test.ts .pi/extensions/subagent/test/runtime/lifecycle-shutdown.test.ts .pi/extensions/subagent/test/runtime/lifecycle-waiters-notifications.test.ts .pi/extensions/subagent/test/runtime/lifecycle-handoff.test.ts .pi/extensions/subagent/test/runtime/uce-16-soft-operational-degradation.test.ts` → exit 0, 77 pass / 0 fail.
  - `node tools/run-subagent-tests.mjs` with the compat-6 + compat-7 wrapper set (the prior group-06/07 timeout content) → exit 0, 128 pass / 0 fail, 17.6 s (no 240 s timeout, no gate edits).
  - `node tools/run-subagent-tests.mjs` with compat-3 + compat-4 wrappers → exit 0, 171 pass / 0 fail, 24.1 s; compat-5 wrappers → exit 0, 69 pass / 0 fail, 24.5 s.
  - `node --test .pi/extensions/subagent/test/persistence/persistence-recovery.test.ts .pi/extensions/subagent/test/runtime/lifecycle-handoff.test.ts` → exit 0, 13 pass / 0 fail.
- **Collector uncertainty matrix retained:** duplicate usage terminals (`worker-usage-duplicate`), duplicate child transcripts (`worker-session-duplicate`), malformed/duplicate-id durable run indexes (`worker-runs-index-unreadable`), transcript-vs-usage conflicts (`worker-usage-conflict`), identity conflicts (`worker-model-conflict`), incomplete workers, ambiguous empty directories and wrong routes all stay fail-closed with observed lower bounds preserved, null unknown totals, distinct identity vs usage reasons, and `totalUsageSignal(...).known=false` for uncertain cases. Exact mode-matched pre-dispatch proof and legacy fields/readers remain intact.
- **Boundary checks / sentinel scan:** New warnings, tests and this evidence contain only synthetic IDs/counts and bounded reason codes; no raw sessions, prompts, source, credentials, sensitive paths or arbitrary labels were retained. No live calls or ledger/result edits occurred.
