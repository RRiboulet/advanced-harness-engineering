---
id: "benchctl-08"
status: done
blocked-by: ["benchctl-07"]
---

# benchctl-08: Restart-safe explicit benchmark continuation

**Parent:** [Benchmark evidence and run control after V3](../2027-01-01-benchmark-evidence-and-run-control.md)
**Requirements:** R5 — restart-safe explicit continuation (BENCH-01–03)
**Blocked by:** [benchctl-07](2027-01-01-benchmark-evidence-and-run-control-07-safe-pause-after-task-group.md)
**Priority:** P1
**Status:** done — explicit offline restart-safe continuation implemented over persisted synthetic pause state
**Conflict group:** Explicit `resume <plan-id>` scheduling over persisted pause/plan/ledger state under the existing reservation lock and `tools/bench/run.test.mjs` / `tools/bench/isolated-run.test.mjs` are one-owner-at-a-time. This ticket owns restart/continuation sequencing and idempotent resume validation; benchctl-07 owns pause request/boundary semantics, and the authorization ledger owns spend/reservation/progress. Consume benchctl-07 state through the agreed boundary without editing its owner logic. Serialize shared runner/ledger-lock edits with benchctl-07/10; no edits to historical results.

## Scope

Provide benchmark scheduling `resume <plan-id>` (not `subagent_resume`) that is restart-safe and explicit. After a pause and process restart, two simultaneous resumes must dispatch the next unrun cell once. A continuation requires a valid explicit scope covering only unrun work and auditable prior spend.

Reject stale fingerprints, pending ambiguous attempts, spent or expired grants, route drift and previously attempted cells, and fail closed when the plan/lock/scope is unavailable. Terminal integrity, authorization or budget stops take precedence even mid-group. There is no implicit new grant, replay, reset, automatic retry or replacement task, and no next reservation on terminal evidence failure. Preserve completed prefix, remaining ordered cells, prior outcomes and prior spend.

## Exclusions

No `subagent_resume`; no live plan, provider call, credential use, network access, spend or live-spend authorization; no new grant, implicit continuation, replay, reset, automatic retry or replacement task; no stale fingerprint, pending ambiguous attempt, spent/expired grant, route drift or previously attempted cell accepted; no deadline/provider change; no retroactive ledger edit or changed reservation/spend semantics; no real result writes or historical edits; no edits to benchctl-07 pause owner logic or upstream stop reasons; no tracker or plan edits.

## Shared contracts

- **Cell identity and joins:** A cell is one planned attempt at a specific task, arm, model route and pinned protocol; a task group contains all scheduled arms for one task in frozen order. Bind evidence to authorization ID, existing logical cell key, plan fingerprint, fixture tree, harness revision, actual prompt and instruction digests, grader and test-manifest digests, model route, tool permissions and timeout policy. Reject inconsistent joins; never use the output label alone as identity.
- **Versioned evidence envelope and ownership:** New results use the one shared versioned evidence envelope. Preserve legacy fields and readers, explicitly distinguish absent legacy evidence from an empty successful result, and make unsupported versions ineligible for verification. Readers must not silently pool different protocols. Publish sanitized counts, stable IDs, bounded reason codes and opaque references only; never publish raw diagnostics, prompts, model sessions, sensitive paths, source or arbitrary test labels through new fields. The runner owns capture/publication and capture fields; the isolated grader owns check observations; the accounting reader owns usage reconciliation; the authorization ledger owns spend/reservation/progress; report/summarize readers consume sanctioned fields read-only. This ticket owns only continuation sequencing/validation state and never a parallel envelope or another owner's mutable state.
- **Separate outcomes and fail-closed stops:** Report execution, grader result, evidence completeness, accounting validity and verified-win eligibility separately. An ordinary failing check is a measured failure, not a retry or reason to invalidate known usage. Missing required evidence, unsafe isolation, route mismatch or unknown usage blocks a verified win and further dispatch under the applicable stop policy. Preserve the original outcome even when later verification is unavailable.
- **No scope creep or new authorization:** No default promotion, blanket live reviewer, host fallback, retroactive ledger edits, new provider, automatic retry, replacement task, model/check deadline change, live call, live-spend/allowlist/storage approval, implementation outside this ticket's ownership, or tracker/plan edit. No acceptance or efficiency claim is made from this specification or from synthetic fixtures.

## Acceptance criteria

- [x] After pause and process restart, explicit `resume <plan-id>` dispatches the next unrun cell exactly once. Two simultaneous resumes under the reservation lock dispatch cell four once; the second is harmless with no duplicate start or reservation. Completed prefix, remaining ordered cells and auditable prior spend are preserved.
- [x] **Rejection cases:** stale fingerprints, pending ambiguous attempts, spent/expired grants, route drift, previously attempted cells, scope covering already-run work, missing explicit scope and unavailable plan/lock state are rejected with bounded reasons and zero dispatch, start or reservation.
- [x] A continuation validates explicit scope covering only unrun work and auditable prior spend. Terminal integrity, authorization or budget stops take precedence even mid-group; there is no implicit new grant, replay, reset, automatic retry or replacement, and terminal evidence failure prevents the next reservation while preserving the original outcome.
- [x] Crash and lock-contention fixtures demonstrate restart-safe persisted plan/ledger transitions with exactly-once dispatch/reservation and no lost/duplicated completed prefix or spend. Ordinary check failure does not retry or invalidate known usage.
- [x] New continuation fields use the shared versioned envelope and publish only sanitized counts, stable IDs, bounded reason codes and opaque references. Legacy fields/readers remain compatible, absent legacy evidence is distinct from an empty success, unsupported envelope versions are ineligible and readers do not pool protocols.
- [x] Synthetic sentinel scans of continuation records, reports, errors and plan/ledger projections find no raw diagnostics, prompts, sessions, sensitive paths, source or arbitrary labels; no live calls or real spend occur.

## Failure conditions

Any unmet criterion, duplicate cell dispatch/reservation, implicit resume/new grant/replay/reset/retry, acceptance of stale/pending/spent/route-drift/attempted-cell state, lost prior spend/prefix, raw leak, or scope/live/authorization expansion fails the ticket.

## Validation

```sh
node --test tools/bench/run.test.mjs tools/bench/isolated-run.test.mjs
```

**Boundary evidence to record (offline, synthetic/stub plans):** revision and dirty state, exact commands/exits/test counts, crash and lock-contention fixtures, the two-simultaneous-resume race showing cell four dispatched once with no duplicate start/reservation, and persisted plan/ledger snapshots after every transition with completed prefix, remaining cells and prior spend intact. Record the full rejection matrix with zero side effects, terminal-stop precedence and terminal-evidence no-next-reservation results, plus a sentinel scan finding no raw sessions/prompts/paths/source. Confirm no `subagent_resume`, live calls, credentials, real result edits or historical changes occurred.

## Implementation evidence (offline, synthetic/stub-only, 2027-01-01)

- **Revision / dirty state:** `3486c1a07448b0b2fe42c02811f3b816a430fe45` with preserved pre-existing dirty working tree; no commits. Owned files: `tools/bench/lib/run-control.mjs`, `tools/bench/run-control.test.mjs`, additive CLI wiring in `tools/bench/run.mjs`, this ticket. No `subagent_resume`, live provider/network/credential call, real result/ledger edit or historical change occurred.
- **CLI and scope:** `node tools/bench/run.mjs resume <plan-id> --stub-state-dir <dir> --continuation-scope <file>` (benchmark scheduling, not worker resume). Scope JSON is explicit data `{version:1, kind:"bench-continuation-scope-v1", planId, planFingerprint, authorizationId, route, cells}`; `cells` must exactly equal the persisted remaining ordered cells. Any extra scope key is rejected. Resume validates under the same synthetic reservation lock before claiming/dispatching and calls no external executor.
- **TDD red → green:** after benchctl-07's 4/4 green, ticket 08 tests were added and `node --test tools/bench/run-control.test.mjs` failed 6 tests at `resume-not-implemented`; after implementation the file passed 11/11. `node --test tools/bench/run.test.mjs tools/bench/isolated-run.test.mjs` → exit 0, tests 261, pass 261, fail 0.
- **Resume/continuation fixture:** paused 3×3 plan with a measured failed prefix cell (320 prior tokens). Explicit resume completed cells 4–9 once: `status:"completed"`, `attempts:9`, `completedPrefix` length 9, `nextCell:null`, `remainingCells:[]`; ledger `pending:null`, `committed:9`, `usedCells:9` (9 unique), prior committed entries preserved byte-equivalent with 920 total known tokens; profiles 9, credentials empty, lock absent; `continuation.priorSpend {attempts:3, knownTokens:320}` and exact `scopeDigest` recorded. Repeated resume after completion was harmless `repeated:true` with unchanged state bytes.
- **Simultaneous resume race:** two real CLI `resume` processes started concurrently over the same paused plan. Both exited 0; one completed the plan, the other returned harmless `already-active`/`repeated` without dispatch. Persisted ledger had cell four once in `committed` and once in `usedCells`, 9 unique used cells, 9 profiles, no duplicate reservation/start.
- **Rejection matrix (all nonzero, bounded reason, plan+ledger byte-unchanged, no new profile/lock leak):** missing explicit scope `continuation-scope-required`; stale scope fingerprint `plan-fingerprint-mismatch`; route drift `route-drift`; scope covering already-run cell `scope-covers-attempted-cell`; partial/non-exact scope `scope-cells-invalid`; new grant authorization id `scope-authorization-mismatch`; terminal stop precedence `terminal-stop-precedence`; spent grant `budget-exhausted`; expired grant `authorization-expired`; missing/unavailable state `control-state-unavailable`; lock contention `authorization-busy` leaving existing lock untouched.
- **Crash / terminal evidence:** real SIGKILL fixture left `state.status:"running"` and ledger `pending` for cell two; resume rejected `pending-reservation-unresolved` with no profile/state/ledger change. Resumed cell four with terminal integrity failure stopped at 4 attempts with `terminalStop.reason:"evidence-integrity"`, original failed outcome preserved, ledger pending cleared, and zero cell-five profile/reservation.
- **Envelope/leaks:** continuation/pause fields use versioned `bench-run-control-v1`; cell records use shared `bench-evidence-v1`; reader distinguishes absent vs legacy vs unsupported version/protocol and rejects pooling. Sentinel scans of plan/ledger/outputs found no raw prompts/sessions/paths/source/labels.
