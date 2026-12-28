---
id: "retro-09"
status: done
blocked-by: []
---

# retro-09: Carry findings across reviews

**Parent:** [Prevent recurring Pi session failures](../2026-12-26-pi-session-retro.md)
**Requirements:** R9
**Blocked by:** None
**Status:** done

## Scope

Carry review evidence across revisions in the review extension and orchestrator settlement check. Key findings by change and stable ID; distinguish legacy missing evidence from clean results.

## Exclusions

No global cross-change blockers, raw transcript storage or mandatory additional review.

## Acceptance criteria

- [x] Within the same change, a later passing review cannot erase an earlier finding.
- [x] Each finding needs a stable identifier, original evidence and revision, severity, disposition and supporting evidence.
- [x] Unresolved blockers prevent settlement.
- [x] Require explicit user acceptance for deferred risk; record why a finding was disproved or which verification demonstrates a fix.
- [x] Do not require an extra review merely to preserve history.

## Validation

1. Show the prior failure or a minimal broken fixture before accepting the guardrail.
2. Replay two reviews of one change where the second omits R2–R4. Confirm settlement remains blocked across restart and a new head until findings are accounted for. Exercise duplicate delivery, invalidated fix evidence and a separate unrelated change.
3. Remove the fault and record the passing result. Run `node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts`

## Evidence

- Red before the fixes (new regression cases added first): `node --test --test-concurrency=1 .pi/extensions/subagent/test/review-continuity.test.ts` failed on the mixed blocked report dropping its textual unresolved blocker, empty/older snapshots erasing findings, a pre-existing dirty diff review not being recorded, timestamp-derived revision fallback, stale branch identity / unpinned dispatch identity, and the child report prompt omitting `findings`/`revision`. `node --test --test-concurrency=1 --test-name-pattern="R9:" .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts` ran 5 tests: 1 passed, 4 failed (ledger blockers settled past `settleAttemptCap`; a live-run override persisted `deferred` acceptance; a blocked pre-existing review was not persisted; ordinary reviewer dispatch lacked the findings contract and prior findings).
- Implemented: `review-findings.ts` now monotonic-unions persisted snapshots (empty/partial snapshots cannot erase history), keeps textual `unresolved` blockers in mixed blocked reports, exposes the shared findings contract/prior-findings formatter and a git-based `reviewRevision`; `delegation.ts` records every completed review for its change regardless of session dirty state, refreshes the active change key on settlement, and pins each reviewer to its dispatch/run-start change identity; `delegation-runtime.ts` keeps unresolved ledger blockers distinct from the bounded steering cap (blocked even at cap or with disabled roles, and `hasPendingGate`/`isCompletionGateSatisfied` stay pending/unsatisfied past the cap), removes review-finding acceptance from live-run overrides, refreshes active change identity on boundaries, skips writing empty ledger snapshots, and appends the shared findings contract plus prior open findings to ordinary reviewer/security-reviewer dispatch prompts; `subagent/report.ts` child envelope instructions now request `findings` and `revision`; cross-extension review-ledger imports in `review.ts` and `subagent/index.ts` now go through `orchestrator/events.ts`.
- Green focused: `node --test --test-concurrency=1 .pi/extensions/subagent/test/review-continuity.test.ts .pi/extensions/subagent/test/report.test.ts .pi/extensions/subagent/test/report-findings-hardening.test.ts` → 43 passed, 0 failed. `node --test --test-concurrency=1 .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts` → 100 passed, 0 failed (includes all 7 R9 cases, the cap fail-closed case, the live-run override isolation case, the pre-existing-diff persistence/restart case, and ordinary reviewer continuity dispatch). `node --test --test-concurrency=1 .pi/extensions/subagent/test/orchestrator-delegation.test.ts` → 191 passed, 0 failed. Affected review/report/architecture run (`review-continuity`, `review.test`, `report.test`, `report-findings-hardening`, `architecture.test`) → 77 passed, 0 failed.
- Full subagent suite and final gate were not run in this delegated slice (explicitly out of scope for this task); the prior stale completion claims remain to be refreshed by the combined-tree gate run.
- Security remediation for the two remaining R9 review-authorization findings: `mergeReviewFindings` and restored snapshot merging now preserve an earlier finding's blocking severity against any later report downgrade regardless of changed evidence/support; explicit user acceptance now requires the documented `/gate override --accept-findings <id> [<id> ...] -- <reason>` syntax with exact, case-sensitive whitespace-delimited ids before the first standalone `--`, and prose mentions or generic overrides never defer findings (`docs/harness/reviews.md`, `docs/harness/extensions.md`, `docs/harness/workflow-schema.md`, runtime blocked guidance).
- Red before remediation (tests added first): `node --experimental-strip-types --test --test-concurrency=1 .pi/extensions/subagent/test/review-continuity.test.ts` → 16 tests, 12 passed, 4 failed (severity downgrade with changed evidence/support stored P3; restored snapshot downgraded P3; prose override "explicit user acceptance of R3 only" accepted R3; hostile id `settle` accepted by override prose "settle anyway"). `node --experimental-strip-types --test --test-concurrency=1 --test-name-pattern="R9 runtime|R9: reviewer finding blocks|Ticket 01: blocking review finding" .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts` → 4 tests, 2 passed, 2 failed (runtime downgrade stored P3; runtime hostile id `settle` accepted by unrelated `/gate override settle anyway`).
- Green after remediation: `node --experimental-strip-types --test --test-concurrency=1 .pi/extensions/subagent/test/review-continuity.test.ts` → 16 passed, 0 failed; `node --experimental-strip-types --test --test-concurrency=1 .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts` → 102 passed, 0 failed; `node --experimental-strip-types --test --test-concurrency=1 .pi/extensions/subagent/test/review-continuity.test.ts .pi/extensions/subagent/test/review.test.ts .pi/extensions/subagent/test/orchestrator-gate.test.ts .pi/extensions/subagent/test/uce-gate-review-remediation.test.ts` → 155 passed, 0 failed; `node --experimental-strip-types --test --test-concurrency=1 .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/report.test.ts .pi/extensions/subagent/test/report-findings-hardening.test.ts` → 222 passed, 0 failed; `git diff --check` → clean. No full gate run and no commit, per task scope.
- Latest follow-up security fixes: unresolved blocking severity cannot be downgraded by changed evidence, explicit user acceptance requires exact `--accept-findings <id>... -- <reason>` syntax, and fresh review report identities distinguish genuine reopening from replay while preserving the original finding revision. Latest scoped regression command including review-continuity passed 49/49; a delta security re-review and full integrated gate remain tracked by retro-13.

