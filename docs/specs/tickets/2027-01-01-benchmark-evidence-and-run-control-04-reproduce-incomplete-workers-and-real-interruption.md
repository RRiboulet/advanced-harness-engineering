---
id: "benchctl-04"
status: done
blocked-by: []
---

# benchctl-04: Reproduce incomplete-worker lifecycles and distinguish real interruption

**Parent:** [Benchmark evidence and run control after V3](../2027-01-01-benchmark-evidence-and-run-control.md)
**Requirements:** R3 — reproduce incomplete sessions and distinguish real interruption with a deterministic lifecycle regression (BENCH-01–03)
**Blocked by:** None
**Priority:** P0
**Status:** done
**Conflict group:** Synthetic producer → durable state → collector lifecycle fixtures and reproduction regression in `.pi/extensions/subagent/test/bench.test.ts`, the affected producer lifecycle test and `tools/bench/isolated-run.test.mjs` are one-owner-at-a-time. This ticket owns deterministic reproduction, classification evidence and the failing-before regression only; [benchctl-05](2027-01-01-benchmark-evidence-and-run-control-05-reconcile-usage-and-stop-on-uncertainty.md) owns the production correction and reconciliation. Consume existing evidence shapes read-only; do not alter result/ledger semantics or add envelope fields. Serialize test/fixture edits with benchctl-05/10; no edits to historical results or raw sessions.

## Scope

First reproduce the incomplete-session symptom with synthetic records at the producer → durable state → collector boundary. Distinguish delayed flush, lost terminal events, genuine interruption and rejected pre-dispatch calls. Do not infer the cause from a worker ID.

Build a deterministic lifecycle regression that fails before the correction for the asserted reason and passes afterward. Retain the existing exact, mode-matched pre-dispatch proof requirement in the fixtures. Record the demonstrated producer/durable-state/collector cause, or explicitly report that no cause was reproduced and keep the fix open; do not implement a speculative production fix in this ticket.

## Exclusions

No production reconciliation or stop/reservation correction (owned by benchctl-05); no causal inference from a worker ID; no raw model sessions, prompts, sensitive paths or source in evidence; no new model call, provider, network request, credential use or live spend; no automatic retry, replacement task, deadline change or ledger edit; no new evidence envelope or field; no edits to historical results; no tracker or plan edits.

## Shared contracts

- **Cell identity and joins:** A cell is one planned attempt at a specific task, arm, model route and pinned protocol; a task group contains all scheduled arms for one task in frozen order. Bind evidence to authorization ID, existing logical cell key, plan fingerprint, fixture tree, harness revision, actual prompt and instruction digests, grader and test-manifest digests, model route, tool permissions and timeout policy. Reject inconsistent joins; never use the output label alone as identity.
- **Versioned evidence envelope and ownership:** New results use the one shared versioned evidence envelope. Preserve legacy fields and readers, explicitly distinguish absent legacy evidence from an empty successful result, and make unsupported versions ineligible for verification. Readers must not silently pool different protocols. Publish sanitized counts, stable IDs, bounded reason codes and opaque references only; never publish raw diagnostics, prompts, model sessions, sensitive paths, source or arbitrary test labels through new fields. The runner owns capture/publication and capture fields; the isolated grader owns check observations; the accounting reader owns usage reconciliation; the authorization ledger owns spend/reservation/progress; report/summarize readers consume sanctioned fields read-only. This ticket adds no envelope fields; it produces synthetic reproduction fixtures and classification evidence for the accounting owner and never a parallel envelope or another owner's mutable state.
- **Separate outcomes and fail-closed stops:** Report execution, grader result, evidence completeness, accounting validity and verified-win eligibility separately. An ordinary failing check is a measured failure, not a retry or reason to invalidate known usage. Missing required evidence, unsafe isolation, route mismatch or unknown usage blocks a verified win and further dispatch under the applicable stop policy. Preserve the original outcome even when later verification is unavailable.
- **No scope creep or new authorization:** No default promotion, blanket live reviewer, host fallback, retroactive ledger edits, new provider, automatic retry, replacement task, model/check deadline change, live call, live-spend/allowlist/storage approval, implementation outside this ticket's ownership, or tracker/plan edit. No acceptance or efficiency claim is made from this specification or from synthetic fixtures.

## Acceptance criteria

- [x] Synthetic records at the producer → durable state → collector boundary deterministically reproduce the incomplete-worker symptom; repeated runs yield the same failing result for the asserted reason before any correction. Classification distinguishes delayed flush, lost terminal events, genuine interruption and rejected pre-dispatch calls without relying on a worker ID.
- [x] The deterministic lifecycle regression fails before correction and is written to pass after the demonstrated correction; no production reconciliation fix is hidden in this ticket. The exact, mode-matched pre-dispatch proof requirement is retained in the fixtures.
- [x] **Characterization cases:** fixtures cover a completed worker whose final write is delayed, five real launches plus two proven refusals (five launched workers), a genuinely incomplete worker among six identified workers, ambiguous empty directories, malformed index, conflicting totals, duplicate terminal evidence and wrong route. Each case exposes the observable boundary state and distinguishes identity from usage reasons without claiming corrected totals before benchctl-05.
- [x] If the symptom cannot be reproduced, the ticket records a gap and keeps the fix open; it does not infer a cause or change production behavior speculatively.
- [x] Evidence is sanitized and contains no raw sessions, prompts, diagnostics, sensitive paths, source or arbitrary labels; no live calls, ledger/result writes or historical-result edits occur.
- [x] Existing legacy fields/readers remain compatible, absent legacy evidence is distinct from an empty success, unsupported envelope versions are ineligible and readers do not pool protocols.

## Failure conditions

Any unmet criterion, cause inferred from a worker ID, speculative production fix, raw-session leakage, non-deterministic regression, deletion/weakening of the pre-dispatch proof, or scope/live/authorization expansion fails the ticket.

## Validation

```sh
node --test .pi/extensions/subagent/test/bench.test.ts tools/bench/isolated-run.test.mjs
```

Then run the affected producer lifecycle test named by the reproduction (add or identify it before claiming done) together with the command above.

**Boundary evidence to record (offline only):** revision and dirty state, exact commands/exits/test counts, repeated deterministic regression output proving the failing-before state, synthetic producer → durable state → collector traces/records without raw sessions, the cause classification (delayed flush, lost terminal event, genuine interruption, rejected pre-dispatch call) or explicit no-reproduced-cause gap, and the affected producer lifecycle test path/result. Record that exact mode-matched pre-dispatch proof fixtures are retained, no production fix or ledger/result edit was made, and a sentinel scan finds no raw sessions or sensitive diagnostics.


## Boundary evidence recorded (offline, 2027-01-01 checkout)

- **Revision / dirty state:** `3486c1a07448b0b2fe42c02811f3b816a430fe45` plus dirty working tree (preserved pre-existing edits).
- **Deterministic failing-before regression:** `node --test tools/bench/worker-lifecycle.test.mjs` exited 1 with 1 failure before correction: the fixture exercised the real parent runtime with a fake RPC child whose final worker transcript write was delayed; the producer persisted `runs.json` terminal `completed` and released (killed) the child before the final identity/usage write landed. Assertion failed: `terminal evidence must wait for the delayed final transcript write`. Repeated fixture control: affected producer lifecycle test path `tools/bench/worker-lifecycle.test.mjs` (all synthetic temp state; no model/network/credential/result/ledger write).
- **Classification matrix (producer → durable state → collector):**
  - delayed final flush: observed complete RPC usage/identity, delayed final child transcript write, premature terminal publication (reproduced cause);
  - lost terminal event: child exits without settling; producer settles `failed`, preserves durable transcript usage; collector reports known usage with original failed outcome;
  - genuine interruption: confirmed abort leaves durable `interrupted` (active) status + partial transcript; collector marks usage unknown, reason `worker-session-incomplete`, observed tokens preserved;
  - rejected pre-dispatch calls: exact mode-matched fork/lineage refusal fixtures remain in dirty `.pi/extensions/subagent/test/bench.test.ts`; five real launches + two proven refusals = five dispatched workers.
- **Characterization fixtures (all in `tools/bench/worker-lifecycle.test.mjs`):** delayed final write, 5 launches + 2 proven refusals, genuinely incomplete worker among six identified workers (observed spend 70 preserved, usage reason distinct from identity), ambiguous empty directories (no count matching), malformed and duplicate-id durable index, conflicting transcript/usage totals (observed lower bound 100 preserved, total null), duplicate usage terminal + duplicate child transcript, wrong route + identity conflict, genuine interruption, lost terminal event. Existing legacy fields/readers and unsupported-envelope handling were not changed; exact mode-matched pre-dispatch proofs were retained.
- **Sentinel scan:** new fixtures and recorded evidence contain only synthetic IDs/counts/reason codes and relative test paths; no raw sessions, prompts, diagnostics, sensitive paths, source, credentials or arbitrary labels were retained. No production fix was added in benchctl-04; production correction is recorded in benchctl-05.
