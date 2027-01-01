---
id: "benchctl-10"
status: blocked
blocked-by: ["benchctl-02", "benchctl-06", "benchctl-08", "benchctl-09"]
---

# benchctl-10: Offline integrated matrix, legacy compatibility, rollback and readiness

**Parent:** [Benchmark evidence and run control after V3](../2027-01-01-benchmark-evidence-and-run-control.md)
**Requirements:** R1–R6 delivery, verification and rollback readiness (BENCH-01–03)
**Blocked by:** [benchctl-02](2027-01-01-benchmark-evidence-and-run-control-02-approved-protected-storage-and-expiry.md), [benchctl-06](2027-01-01-benchmark-evidence-and-run-control-06-comparable-token-and-cost-reports.md), [benchctl-08](2027-01-01-benchmark-evidence-and-run-control-08-restart-safe-explicit-continuation.md), [benchctl-09](2027-01-01-benchmark-evidence-and-run-control-09-isolated-skills-only-arm.md)
**Priority:** P0/P1 integrated rollout readiness gate
**Status:** blocked — waits on benchctl-02/06/08/09 before integrated offline readiness can be assessed
**Conflict group:** Read-only integrated verification over all benchctl outputs and rollout/rollback readiness evidence are one-owner-at-a-time; this ticket owns only its integration matrix and readiness evidence, not production owner logic. Do not edit benchctl-01–09 owner code, historical results, ledgers, trackers or plans; report defects to the owning ticket. Serialize full gate and timed verification runs with other host-load-sensitive work. No live calls or spend.

## Scope

Demonstrate the full offline integrated path across R1–R6 using synthetic/disposable fixtures: exact private capture → replay, approved protected-storage expiry/purge obligations, trusted case results, worker lifecycle reconciliation and stop on uncertainty, comparable token/cost reports, safe pause after a task group, restart-safe explicit continuation, and the isolated skills-only arm with a synthetic pinned allowlist.

Demonstrate legacy read compatibility, a full stub matrix with failures, pause/restart, leak checks, and rollback by disabling new writes/arms while retaining compatible readers, stop records, expiry and purge obligations. Before rollout run `node tools/quality-gate.mjs --stage final_gate` and `node tools/branch-base.mjs`; demonstrate legacy read compatibility, full stub matrix with failures, pause/restart and leak checks. Record readiness honestly, including remaining owner decisions and unapproved live work. No acceptance or efficiency claim is made.

## Exclusions

No live calls, provider/network access, credential use, spend or live-spend authorization; no default promotion or acceptance/efficiency claim; no modifying or weakening benchctl-01–09 owner logic, tests or evidence; no historical result edits, retroactive ledger edits or budget/reservation changes; no new provider, automatic retry, replacement task or deadline change; no raw candidate/session/prompt/path/source retention or publication; no rollback that breaks compatible readers, stop records, expiry or purge obligations; no tracker or plan edits.

## Shared contracts

- **Cell identity and joins:** A cell is one planned attempt at a specific task, arm, model route and pinned protocol; a task group contains all scheduled arms for one task in frozen order. Bind evidence to authorization ID, existing logical cell key, plan fingerprint, fixture tree, harness revision, actual prompt and instruction digests, grader and test-manifest digests, model route, tool permissions and timeout policy. Reject inconsistent joins; never use the output label alone as identity.
- **Versioned evidence envelope and ownership:** New results use the one shared versioned evidence envelope. Preserve legacy fields and readers, explicitly distinguish absent legacy evidence from an empty successful result, and make unsupported versions ineligible for verification. Readers must not silently pool different protocols. Publish sanitized counts, stable IDs, bounded reason codes and opaque references only; never publish raw diagnostics, prompts, model sessions, sensitive paths, source or arbitrary test labels through new fields. The runner owns capture/publication and capture fields; the isolated grader owns check observations; the accounting reader owns usage reconciliation; the authorization ledger owns spend/reservation/progress; report/summarize readers consume sanctioned fields read-only. This ticket owns only integrated verification evidence and changes no production fields or another owner's mutable state.
- **Separate outcomes and fail-closed stops:** Report execution, grader result, evidence completeness, accounting validity and verified-win eligibility separately. An ordinary failing check is a measured failure, not a retry or reason to invalidate known usage. Missing required evidence, unsafe isolation, route mismatch or unknown usage blocks a verified win and further dispatch under the applicable stop policy. Preserve the original outcome even when later verification is unavailable.
- **No scope creep or new authorization:** No default promotion, blanket live reviewer, host fallback, retroactive ledger edits, new provider, automatic retry, replacement task, model/check deadline change, live call, live-spend/allowlist/storage approval, implementation outside this ticket's ownership, or tracker/plan edit. No acceptance or efficiency claim is made from this specification or from synthetic fixtures.

## Acceptance criteria

- [ ] The offline integrated matrix exercises R1–R6 on synthetic/disposable fixtures, including ordinary measured failures, tampered/incomplete/ambiguous/malformed evidence, unknown accounting, unavailable policy, forbidden/unpinned skill and contradiction cases. Ordinary check failures remain measured without retry; invalid/unsafe/unknown/route-mismatch evidence blocks verified-win eligibility and further dispatch while preserving the original outcome.
- [ ] Matrix coverage includes exact private capture/replay with synthetic sentinel, approved protected-storage permissions/expiry/purge obligations from benchctl-02 (or an explicit unavailable result if approval is absent, which blocks readiness), trusted case results matching a frozen manifest, reconciliation of delayed-flush/real-interruption/refusals, comparable token/cost report reconciled to a synthetic ledger, stub pause with no fourth-cell start/reservation, restart-safe single dispatch on two resumes, and isolated skills-only arm versus Vanilla with a synthetic pinned allowlist.
- [ ] Legacy read compatibility is demonstrated without editing historical results or ledgers: legacy fields/readers load, absent legacy evidence is distinct from an empty success, unsupported envelope versions are ineligible for verification, readers do not pool protocols, and no production field is renamed or weakened.
- [ ] Rollback is demonstrated by disabling new writes and the skills-only arm while compatible readers, stop records, expiry and purge obligations continue to work; paused/restarted plans fail closed without implicit continuation, new grants, replay or raw retention.
- [ ] Leak checks scan reports, errors, dry-run plans, sandbox inventory, stop/pause records, expiry receipts and new envelope fields for synthetic sentinels: no raw prompts, sessions, sensitive paths, source, credentials or arbitrary labels appear. Permissions, sandbox invisibility and purge are manually inspected where storage is approved.
- [ ] On the recorded revision, `node tools/quality-gate.mjs --stage final_gate` and `node tools/branch-base.mjs` are run and recorded with exact commands, exits and receipts. Both pass, or readiness remains blocked with the failing owner/step reported; failures are never waived. The readiness note lists remaining owner decisions (storage approval, allowlist/experiment choice and fresh live authorization through wave1-09) and states no live approval, default promotion or acceptance/efficiency claim.

## Failure conditions

Any unmet criterion, untested boundary, waived/failed gate or branch check, legacy incompatibility, broken rollback, missed expiry/purge obligation, raw leak, live call/spend, historical/ledger edit, acceptance/efficiency claim, or scope/authorization expansion fails the ticket and keeps readiness blocked.

## Validation

```sh
node --test tools/bench/final-review.test.mjs tools/bench/isolated-run.test.mjs
node --test tools/bench/run.test.mjs tools/bench/isolated-run.test.mjs
node --test .pi/extensions/subagent/test/bench.test.ts tools/bench/isolated-run.test.mjs
node --test .pi/extensions/subagent/test/bench.test.ts tools/bench/run.test.mjs
node --test tools/bench/run.test.mjs tools/bench/isolation.test.mjs tools/bench/skills.test.mjs
node tools/quality-gate.mjs --stage final_gate
node tools/branch-base.mjs
```

**Boundary evidence to record (offline, frozen revision):** revision and dirty state, exact commands/exits/test counts and gate receipts; the integrated R1–R6 matrix with failure/unknown/unavailable/contradiction rows and preserved original outcomes; legacy read fixtures and unsupported-version/protocol-pooling results; rollback before/after states showing new writes/arm disabled while readers, stop records, expiry and purge work; pause/restart/two-resume persisted plan/ledger snapshots; manual permission/sandbox-invisibility/purge inspection where approved; and sentinel-scan output. Record the readiness decision and open owner decisions without any live call, spend, tracker/plan edit or acceptance/efficiency claim.
