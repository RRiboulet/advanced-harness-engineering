---
id: "wave21-05"
status: done
blocked-by: []
---

# wave21-05: Preflight recorded authorization before any paid benchmark cell

**Parent:** [Wave 2.1 direct-first adaptive execution specification](../2026-12-28-wave-2-1-direct-first-execution.md)
**Requirements:** R4
**Blocked by:** None
**Status:** done
**Conflict group:** shared tools/bench preflight/runner/tests (serialize with wave21-03/04/06/07; independent of prompt work)

## Scope
Add a preflight gate before any paid cell in `tools/bench/run.mjs` that validates the recorded authorization scope, models, tasks, budget, and required conditions against the [wave1-09](2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md) authorization record. Reject absent, incomplete, expired, wrong-scope, or exhausted authorization—including the past partial pilot's exhausted 150,000 authorization—before starting a cell, recording the reason and unrun cells. Keep `--list`, dry-run, offline stubs, and offline fixtures token-free and usable without live authorization. Reuse the existing [wave2-16](2026-12-28-wave-2-adaptive-execution-16-authorized-live-three-arm-comparison.md) live-comparison gate rather than adding a duplicate authorization store or approval path; default/offline behavior stays unchanged.

## Exclusions
No live provider/model call, token spend, network, or live result cell by default; no bypass/override of absent or exhausted authorization; no invented approval, scope, budget, or hard cap; no duplicate authorization store/schema break; no blocking token-free offline commands behind paid authorization; no editing historical pilot evidence.

## Acceptance criteria
- [x] Before any paid cell, preflight validates recorded authorization scope/models/tasks/budget/conditions and rejects absent/incomplete/wrong-scope/exhausted authorization (including the exhausted 150,000 pilot) with a recorded reason and unrun cells; no live call starts on rejection.
- [x] `--list`, `--dry-run`, and offline fixtures run token-free without live credentials or authorization; no live command is invoked during implementation or verification.

## Failure conditions
- A paid cell runs without a new explicit recorded authorization, outside authorized scope/models/tasks/budget, or under the exhausted 150,000 authorization.
- Preflight is bypassable, unknown/missing authorization is treated as approval, or an invented cap/approval/substitution appears.
- Offline `--list`/dry-run/stub work is made to depend on live authorization or credentials, or historical pilot evidence is modified.

## Validation
```sh
node --test tools/bench/run.test.mjs
node tools/bench/run.mjs --list
```
Manual: inspect the preflight branches in `tools/bench/run.mjs` and the authorization state in [wave1-09](2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md); verify absent/exhausted/wrong-scope offline fixtures refuse before any cell, and confirm no live command, provider call, or credential was used.

## Evidence
### wave21-05 implementation evidence

- **Tested revision:** `e738efa` checkout with uncommitted wave21-03/04/05/06 changes; no commit, branch switch, live provider/model call, credential, network call, or historical result/pilot edit. Existing dirty tickets and untracked pilot evidence preserved; wave1-09 was not edited and remains unstructured/blocked.
- **Changed files:** `tools/bench/lib/authorization.mjs` (new parser/preflight/ledger helpers), `tools/bench/run.mjs` (paid-path preflight and ledger gate before any cell; `--list`/`--dry-run`/`--validate-oracles`/`--recheck` stay authorization-free), `tools/bench/run.test.mjs` (offline fixture checkout + stub-runner tests), `tools/bench/README.md`, tickets 05/06.
- **Recorded authorization source/schema:** existing wave1-09 ticket Evidence must contain exactly one fenced `json bench-authorization` block with exact `version/id/status/scope/recordedAt/expiresAt/arms/models/tasks/maxCells/conditions/budget` fields; prose or absent/multiple/malformed/incomplete records fail closed (`authorization-record-missing`, `authorization-structured-evidence-missing/ambiguous/invalid`, `authorization-incomplete`, `authorization-expired`, `authorization-conditions-invalid`, scope/arm/model/task mismatch). No alternate authorization store, CLI flag, or env variable bypass was added; env claims such as `PI_OFFLINE`/`PI_BENCH_STUB` do not authorize a run.
- **Preflight controls:** canonical `scope.runner/tasksDir/resultsRoot` exact match, exact arms/models/tasks, eight required conditions exactly true, expiry, `maxCells`, one-run-per-cell replay rejection, and rejection of overwriting existing results (`--force` included). Cumulative accounting/ledger is fixed under `tools/bench/results/.authorization/<id>.json`, independent of alternate `--out`/`--state` resets.
- **Offline preflight tests (temporary checkout clones and stubbed binaries only):** absent ticket/block/invalid/expired/incomplete/wrong-scope/arm/model/task/condition records all exit 1 with reason and unrun cells before any spawn; env/CLI stub claims do not bypass; historical 150,000 pilot cells under a matching structured record are refused (`usage-unknown` with observed legacy tokens >150,000, no cell started); `--list` and `--dry-run` exit 0 token-free without authorization; cumulative/replay/`--force`/alternate-state/alternate-out/`maxCells` cases exit as asserted with no extra spawn.
- **Commands/verification:** `node --test tools/bench/run.test.mjs` -> exit `0`, 71 tests, 71 pass, 0 fail; `node tools/bench/run.mjs --list` -> exit `0`; `git diff --check` -> clean. No live command/provider call was made.
- **Limitations:** structured authorization requires an envelope in the existing ticket (the current historical ticket intentionally has none, so all paid runs fail closed); old prose authorizations are never auto-interpreted; ledger fail-closed recovery after a crash/stale lock requires operator inspection rather than automatic lock stealing; stop accounting uses captured `accounting` signals so legacy unattributed cells are treated as unknown, not zero.

### wave21 review correction evidence (findings 1, 2, 3, 5)

- **Scope:** `--recheck` strict offline rejection; shared worktree ledger/lock and root historical evidence; recordedAt reset gap; full-cell secret-like redaction. Prior evidence above is preserved; no live provider/model call, credential, network call, retry, substitution, hard cap, or historical pilot edit was made.
- **Changed files:** `tools/bench/run.mjs`, `tools/bench/lib/authorization.mjs`, `tools/bench/run.test.mjs`, `tools/bench/README.md`, tickets 05/06 evidence.
- **Corrections:** `--recheck` now rejects `--force` and missing stored results before any spawn, and `runCell` has no fallback path to the model runner under `--recheck` (existing stored-result recheck remains token-free without authorization). Authorization ledger/lock paths resolve through `git rev-parse --git-common-dir`/main worktree so linked worktrees share state; result scanning covers both `--out` and the main checkout results tree, committed results are resolved against both roots, and missing ledger/result evidence fails closed instead of zero usage. Historical scan counts every in-scope unattributed cell regardless of `recordedAt`; no timestamp filter can hide the exhausted 150,000 pilot. Every string in a written cell record (including rechecked records) passes both exact `--env` secret replacement and `redactSecretLike`, not only `accounting`.
- **Offline regression tests/fixtures:** added tests covering strict `--recheck` missing/`--force` no-spawn in authorized and unauthorized temp checkouts; post-pilot `recordedAt` refusal using copied historical pilot results; linked `git worktree` sharing ledger/lock paths, refusing replay/pending reservations, and seeing root-checkout pilot evidence absent from the worktree; secret-like tokens (`sk-…`, `ghp_…`, bearer) in prompt/answer/stderrTail/check output redacted from the stored cell record. All tests use stub runners and temporary checkouts only.
- **Commands/verification:** `node --test --test-name-pattern="wave21 review" tools/bench/run.test.mjs` -> 5 pass; `node --test tools/bench/run.test.mjs` -> 76 pass, 0 fail; `node tools/bench/run.mjs --list` -> token-free; `git diff --check` -> clean. No live command was invoked.
- **Limitations:** shared ledger/root scanning assumes normal non-bare Git checkouts shared via a common `.git` dir (independent clones remain separate repositories); a result committed from another linked worktree whose local `--out` is not the main results tree fails closed as `lost-result` rather than being recovered; stale pending/lock recovery remains manual/fail-closed; historical cells without accounting remain unknown, never inferred zero.
