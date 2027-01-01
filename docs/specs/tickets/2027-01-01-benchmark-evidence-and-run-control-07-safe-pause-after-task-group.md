---
id: "benchctl-07"
status: done
blocked-by: ["benchctl-01", "benchctl-03", "benchctl-05"]
---

# benchctl-07: Safe pause after a task group with stub plans

**Parent:** [Benchmark evidence and run control after V3](../2027-01-01-benchmark-evidence-and-run-control.md)
**Requirements:** R5 — pause at a task boundary (BENCH-01–03)
**Blocked by:** [benchctl-01](2027-01-01-benchmark-evidence-and-run-control-01-exact-private-capture-replay.md), [benchctl-03](2027-01-01-benchmark-evidence-and-run-control-03-trusted-case-results-through-reporting.md), [benchctl-05](2027-01-01-benchmark-evidence-and-run-control-05-reconcile-usage-and-stop-on-uncertainty.md)
**Priority:** P1
**Status:** done — offline synthetic stub-only pause boundary implemented under the shared reservation lock
**Conflict group:** Runner scheduling pause boundary, pause request/acknowledgment record persisted under the existing reservation lock, and `tools/bench/run.test.mjs` / `tools/bench/isolated-run.test.mjs` are one-owner-at-a-time. This ticket owns pause request/boundary scheduling state; the authorization ledger owns spend/reservation/progress and remains the single owner of those semantics, while the pause request is guarded under its lock. Consume benchctl-01/03/05 evidence and stop reasons read-only and do not edit their owner logic. Restart-safe continuation belongs to [benchctl-08](2027-01-01-benchmark-evidence-and-run-control-08-restart-safe-explicit-continuation.md). Serialize shared runner/ledger-lock edits with benchctl-08/10; no edits to historical results.

## Scope

Support `--pause-after-task <task-id>` on a frozen plan and a durable `pause` request for an active plan, persisting the pause request under the same lock used for reservations. Acknowledge the exact boundary, reject unknown or already-passed targets, and finish only the authorized task group. Check the boundary before reserving, emitting a start or creating a profile for the next group. Record the completed prefix, next cell, remaining ordered cells and reason. Release the lock and close temporary credentials on pause. A repeated pause is harmless.

`resume` is benchmark scheduling, not `subagent_resume`; restart-safe explicit continuation is implemented by benchctl-08, not this ticket. Terminal integrity, authorization or budget stops take precedence even mid-group; there is no implicit new grant, replay, reset or automatic retry.

This ticket uses synthetic stub plans only (three arms, three tasks) and exercises the unavailable policy: when required evidence/completeness/accounting/stop/authorization state or pause capability is unavailable, report an explicit unavailable/fail-closed status and start or reserve nothing. Do not simulate a launcher failure or treat unavailable pause as a pass.

## Exclusions

No live plan, provider call, credential use, network access, spend or live-spend authorization; no real result writes or historical-result edits; no `subagent_resume`; no new grant, implicit continuation, replay, reset, automatic retry or replacement task; no deadline or provider change; no retroactive ledger edit or changed reservation/spend semantics; no pause target already passed or after the next group starts; no profile creation or start/reservation for the next group; no edits to benchctl-01/03/05 owner logic or benchctl-08 continuation; no tracker or plan edits.

## Shared contracts

- **Cell identity and joins:** A cell is one planned attempt at a specific task, arm, model route and pinned protocol; a task group contains all scheduled arms for one task in frozen order. Bind evidence to authorization ID, existing logical cell key, plan fingerprint, fixture tree, harness revision, actual prompt and instruction digests, grader and test-manifest digests, model route, tool permissions and timeout policy. Reject inconsistent joins; never use the output label alone as identity.
- **Versioned evidence envelope and ownership:** New results use the one shared versioned evidence envelope. Preserve legacy fields and readers, explicitly distinguish absent legacy evidence from an empty successful result, and make unsupported versions ineligible for verification. Readers must not silently pool different protocols. Publish sanitized counts, stable IDs, bounded reason codes and opaque references only; never publish raw diagnostics, prompts, model sessions, sensitive paths, source or arbitrary test labels through new fields. The runner owns capture/publication and capture fields; the isolated grader owns check observations; the accounting reader owns usage reconciliation; the authorization ledger owns spend/reservation/progress; report/summarize readers consume sanctioned fields read-only. This ticket owns only pause request/boundary scheduling state and never a parallel envelope or another owner's mutable state.
- **Separate outcomes and fail-closed stops:** Report execution, grader result, evidence completeness, accounting validity and verified-win eligibility separately. An ordinary failing check is a measured failure, not a retry or reason to invalidate known usage. Missing required evidence, unsafe isolation, route mismatch or unknown usage blocks a verified win and further dispatch under the applicable stop policy. Preserve the original outcome even when later verification is unavailable.
- **No scope creep or new authorization:** No default promotion, blanket live reviewer, host fallback, retroactive ledger edits, new provider, automatic retry, replacement task, model/check deadline change, live call, live-spend/allowlist/storage approval, implementation outside this ticket's ownership, or tracker/plan edit. No acceptance or efficiency claim is made from this specification or from synthetic fixtures.

## Acceptance criteria

- [x] With a stub three-arm, three-task frozen plan, requesting pause during arm two lets arm three finish even if a check fails normally. Exactly three attempts occur, with zero fourth-cell starts or reservations, six unrun cells, clean pause status, completed prefix, next cell, remaining ordered cells and reason recorded, and no simulated launcher failure.
- [x] The boundary is checked before reserving, emitting a start or creating a profile for the next group. Unknown or already-passed pause targets are rejected without side effects. On pause the lock is released, temporary credentials are closed, and a repeated pause is harmless.
- [x] **Failure and unavailable cases:** terminal integrity, authorization or budget stops take precedence even mid-group; unavailable evidence/accounting/stop/authorization state or pause capability fails closed with an explicit unavailable reason and zero starts/reservations; stale fingerprints, spent/expired grants, route drift or previously attempted cells cannot be treated as permission to continue. There is no implicit new grant, replay, reset, automatic retry or replacement.
- [x] Persisted plan, pause state and ledger are inspected after each transition and show exact attempts, no next-group reservation/start/profile and auditable prior spend. Ordinary check failure does not retry or invalidate known usage.
- [x] New pause fields use the shared versioned envelope and publish only sanitized counts, stable IDs, bounded reason codes and opaque references. Legacy fields/readers remain compatible, absent legacy evidence is distinct from an empty success, unsupported envelope versions are ineligible and readers do not pool protocols.
- [x] Synthetic sentinel scans of pause records, reports, errors and plan/ledger projections find no raw diagnostics, prompts, sessions, sensitive paths, source or arbitrary labels; no live calls or real spend occur.

## Failure conditions

Any unmet criterion, fourth-cell start/reservation, premature boundary/profile creation, arm three aborted on an ordinary check failure, simulated launcher failure, swallowing an unavailable/terminal stop, implicit continuation/new grant/replay, raw leak, or scope/live/authorization expansion fails the ticket.

## Validation

```sh
node --test tools/bench/run.test.mjs tools/bench/isolated-run.test.mjs
```

**Boundary evidence to record (offline, stub-only):** revision and dirty state, exact commands/exits/test counts, the synthetic three-arm/three-task plan and transcript of pausing during arm two, after-transition persisted plan/pause/ledger snapshots showing exactly three attempts, zero fourth-cell starts/reservations, six unrun, clean pause status, released lock/temp-credential cleanup and harmless repeat pause. Include crash and lock-contention fixtures, unknown/already-passed target rejections, terminal-stop precedence and unavailable-policy fail-closed results, plus a sentinel scan finding no raw sessions/prompts/paths/source. Confirm no live calls, credentials, real result writes or historical edits occurred.

## Implementation evidence (offline, stub-only, 2027-01-01)

- **Revision / dirty state:** `3486c1a07448b0b2fe42c02811f3b816a430fe45` with preserved pre-existing dirty working tree; no commits. Owned files: `tools/bench/lib/run-control.mjs`, `tools/bench/run-control.test.mjs`, additive CLI wiring in `tools/bench/run.mjs`, this ticket. No live provider/network/credential call, real result/ledger write or historical edit occurred.
- **CLI:** `node tools/bench/run.mjs --stub-plan <file> --stub-state-dir <dir> [--plan-id <id>] [--pause-after-task <task-id>]`; `node tools/bench/run.mjs pause <plan-id> --stub-state-dir <dir> --pause-after-task <task-id>`; restart continuation is `resume <plan-id> --stub-state-dir <dir> --continuation-scope <file>` (benchctl-08). Stub plans are data-only JSON (no arbitrary code executor) in an explicit temporary synthetic state directory; live `tools/bench/results` / `.authorization` paths and `sessions` are rejected, and existing authorization lock/ledger helpers are reused on dedicated synthetic paths without changing lock semantics.
- **TDD red → green:** Ticket 07 red (`node --test tools/bench/run-control.test.mjs`) exited nonzero with 4 failures at `unknown argument: --stub-plan`; after implementation focused 07 tests passed 4/4. Ticket 08 was then added red (6 failures at `resume-not-implemented`) and implemented green (11/11 combined).
- **Pause boundary fixture:** synthetic three-arm × three-task plan (`vanilla`, `current-warn`, `candidate` per task; nine planned cells). Durable `pause task-1` persisted during arm two (cell index 1 running/pending); arm three finished with a measured failed check (tokens preserved), then the plan paused before cell four. Persisted snapshot: `status:"paused"`, `attempts:3`, `completedPrefix` length 3 = cells 1–3, `nextCell` = cell 4, `remainingCells` length 6, `pause.acknowledged:true`, `pause.boundary:"task-1"`, `pause.reason:"pause-after-task"`, `pause.counts {planned:9, attempted:3, passed:2, failed:1, unrun:6, knownTokens:320, unknownUsage:0}`, `pauseRequest:null`; ledger `pending:null`, `committed:3`, `usedCells:3`; profiles only 3 (no cell-four profile), credentials empty, lock absent; repeated pause returned harmless `repeated:true` with unchanged state bytes.
- **Boundary/rejection evidence:** frozen `--pause-after-task` checked before reserve/start/profile; unknown target rejected before creating state; already-passed target on an active plan rejected with unchanged plan bytes; lock contention and unsupported envelope version rejected with unchanged bytes and existing lock preserved; unavailable/missing bindings rejected `plan-evidence-unavailable` with zero state; missing state rejected `control-state-unavailable`. Terminal integrity (`evidence-integrity` after 2 attempts), budget (`reservation-exceeds-soft-target` after 2) and mid-group grant expiry (`authorization-expired` after 1) all stopped before the next reservation/start/profile.
- **Envelope/leaks:** plan state uses versioned `envelope {version:1, protocol:"bench-run-control-v1"}`; committed synthetic cells carry the shared `bench-evidence-v1` envelope; `readStubPlanState` distinguishes absent, legacy-absent, unsupported version/protocol and supported state. Synthetic sentinel scans of persisted plan/ledger/profiles and CLI outputs found no raw prompts/source/paths/sessions/labels; persisted state contains no absolute state or repo paths.
- **Commands:** `node --check tools/bench/lib/run-control.mjs && node --check tools/bench/run.mjs` → exit 0; `node --test tools/bench/run-control.test.mjs` → exit 0, tests 11, pass 11, fail 0; `node --test tools/bench/run.test.mjs tools/bench/isolated-run.test.mjs` → exit 0, tests 261, pass 261, fail 0 (248.1s); `git diff --check` on owned files → exit 0. No live calls, real result writes or historical edits occurred.
