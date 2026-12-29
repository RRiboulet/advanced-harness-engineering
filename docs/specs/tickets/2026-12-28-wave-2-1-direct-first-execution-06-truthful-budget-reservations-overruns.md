---
id: "wave21-06"
status: done
blocked-by: ["wave21-03", "wave21-05"]
---

# wave21-06: Stop truthfully on reservations, unknown usage, and in-flight overruns

**Parent:** [Wave 2.1 direct-first adaptive execution specification](../2026-12-28-wave-2-1-direct-first-execution.md)
**Requirements:** R4
**Blocked by:** wave21-03, wave21-05
**Status:** done
**Conflict group:** shared tools/bench budget accounting/runner/events/tests (serialize with wave21-03/04/05/07; starts after wave21-03 and wave21-05)

## Scope
Using [wave21-03](2026-12-28-wave-2-1-direct-first-execution-03-benchmark-actual-model-accounting-metadata.md)'s parent/worker accounting and [wave21-05](2026-12-28-wave-2-1-direct-first-execution-05-authorization-preflight.md)'s preflight, make budget stops truthful in `tools/bench/run.mjs` and `tools/bench/lib/events.mjs`. Budget accounting includes known parent + worker usage, pending reservations, and unknown usage. Stop before starting a cell when the pending reservation cannot fit or when usage is unknown, recording the reason and unrun cells. Once a soft stop is reached, do not start additional cells. An in-flight cell that crosses a soft stop is recorded truthfully as an overrun with its flag and value, distinct from starting more cells. Soft targets remain soft stops—do not invent hard caps, approvals, retries, or substitutions. The exhausted 150,000 pilot authorization permits no further live call.

## Exclusions
No live calls; no starting additional cells past a soft stop (distinct from recording a truthful in-flight overrun); no starting when reservations or unknown usage cannot be accounted; no treating unknown as zero; no invented hard cap, approval, retry, or substitution; no hiding overrun or unrun cells; no editing historical result/pilot files; no default promotion.

## Acceptance criteria
- [x] Offline tests/fixtures show known parent + worker usage, pending reservations, and unknown usage are combined; starting is refused with recorded reason and unrun cells when a reservation cannot fit or usage is unknown, and unknown is never treated as zero.
- [x] Offline fixtures show a soft stop prevents starting additional cells, while an in-flight cell crossing it is recorded as an overrun with flag and value; no hard cap, approval, retry, substitution, or live call is added.

## Failure conditions
- Starting additional cells past a soft stop, or conflating that with truthfully recording an in-flight overrun.
- Starting while reservations/unknown usage cannot be accounted, or treating unknown as zero.
- Inventing a hard cap, approval, retry, or substitution; hiding unrun cells/overruns; making a live call under the exhausted pilot authorization; or modifying historical results.

## Validation
```sh
node --test tools/bench/run.test.mjs
node tools/bench/run.mjs --list
```
Manual: inspect preflight and budget-stop branches in `tools/bench/run.mjs` and `tools/bench/lib/events.mjs`; run offline stub/fixture scenarios for reservation overflow, unknown usage, post-stop refusal, and in-flight overrun; confirm no live command runs and [wave1-09](2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md) remains exhausted/blocked.

## Evidence
### wave21-06 implementation evidence

- **Tested revision:** `e738efa` checkout with uncommitted wave21-03/04/05/06 changes; no commit, live call, credential, network, historical result/pilot edit, retry, substitution, or invented hard cap/approval.
- **Changed files:** `tools/bench/lib/authorization.mjs` (reservation/ledger helpers), `tools/bench/run.mjs` (`runCell` `budget`/overrun recording, per-cell reservation, pre-start budget gate, cumulative ledger commit, `budget-stop.json` reason/unrun recording), `tools/bench/run.test.mjs`, `tools/bench/README.md`, tickets 05/06.
- **Accounting behavior:** before each paid cell, known committed parent+worker totals plus legacy matching cells, pending reservation, and next `perCellReservationTokens` are checked against `softTargetTokens`. Unknown usage is `null` (never zero) and stops further starts; unresolved pending reservations, held locks, missing committed results, and missing ledger with existing authorized results all fail closed with reason and unrun cells. Each cell writes a pending reservation before spawning and commits captured `totalUsageSignal()` after writing its result; ledger state survives invocations and ignores `--force`/alternate state/alternate out.
- **Offline fixture/test results:** reservation overflow exits 1 with `reservation-exceeds-soft-target`, `budget-stop.json` reason/unrun cells, and zero spawns; in-flight cell crossing soft target records `budget.overrun = {flag:true, value:22, reason:"in-flight-soft-target-overrun"}`, leaves the next cell unrun with zero extra spawn, and a later invocation refuses before start; unknown worker usage records `budget.tokens:null`/`usageKnown:false`/`overrun.flag:null` and stops subsequent starts; pending reservation, concurrency lock, lost ledger, and missing result cases refuse before spawn; normal cumulative totals carry across invocations (42 -> 84 tokens).
- **Commands/verification:** `node --test tools/bench/run.test.mjs` -> exit `0`, 71 tests, 71 pass, 0 fail; `node tools/bench/run.mjs --list` -> exit `0`; `git diff --check` -> clean. No live command was run and wave1-09 remains exhausted/blocked.
- **Limitations:** reservation is a configured per-cell soft-target fit check, not a provider-side hard cap; in-flight overrun value is based on captured usage (unknown remains unknown); stale lock/pending cleanup is manual/fail-closed; legacy cells without accounting contribute unknown rather than inferred zero; no automatic multi-arm ordering enforcement beyond the recorded condition requirement.

### wave21 review correction evidence (findings 1, 2, 3, 5)

- **Scope:** shared worktree ledger/root evidence for reservations; date-filter reset gap in historical budget accounting; full-cell secret-like redaction. Prior evidence above is preserved; no live provider/model call, credential, network call, retry, substitution, hard cap, or historical pilot edit was made.
- **Changed files:** `tools/bench/run.mjs`, `tools/bench/lib/authorization.mjs`, `tools/bench/run.test.mjs`, `tools/bench/README.md`, tickets 05/06 evidence.
- **Corrections:** `--recheck` now rejects `--force` and missing stored results before any spawn, and `runCell` has no fallback path to the model runner under `--recheck` (existing stored-result recheck remains token-free without authorization). Authorization ledger/lock paths resolve through `git rev-parse --git-common-dir`/main worktree so linked worktrees share state; result scanning covers both `--out` and the main checkout results tree, committed results are resolved against both roots, and missing ledger/result evidence fails closed instead of zero usage. Historical scan counts every in-scope unattributed cell regardless of `recordedAt`; no timestamp filter can hide the exhausted 150,000 pilot. Every string in a written cell record (including rechecked records) passes both exact `--env` secret replacement and `redactSecretLike`, not only `accounting`.
- **Offline regression tests/fixtures:** added tests covering strict `--recheck` missing/`--force` no-spawn in authorized and unauthorized temp checkouts; post-pilot `recordedAt` refusal using copied historical pilot results; linked `git worktree` sharing ledger/lock paths, refusing replay/pending reservations, and seeing root-checkout pilot evidence absent from the worktree; secret-like tokens (`sk-…`, `ghp_…`, bearer) in prompt/answer/stderrTail/check output redacted from the stored cell record. All tests use stub runners and temporary checkouts only.
- **Commands/verification:** `node --test --test-name-pattern="wave21 review" tools/bench/run.test.mjs` -> 5 pass; `node --test tools/bench/run.test.mjs` -> 76 pass, 0 fail; `node tools/bench/run.mjs --list` -> token-free; `git diff --check` -> clean. No live command was invoked.
- **Limitations:** shared ledger/root scanning assumes normal non-bare Git checkouts shared via a common `.git` dir (independent clones remain separate repositories); a result committed from another linked worktree whose local `--out` is not the main results tree fails closed as `lost-result` rather than being recovered; stale pending/lock recovery remains manual/fail-closed; historical cells without accounting remain unknown, never inferred zero.
