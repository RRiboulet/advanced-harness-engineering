---
id: "wave6-03"
status: done
blocked-by: ["wave6-01"]
---

# wave6-03: Fresh versus cached verification transparency (S3)

**Parent:** [Wave 6 developer experience planning specification](../2026-12-29-wave-6-developer-experience.md)
**Requirements:** W6-R2
**Blocked by:** wave6-01 (S1 contract handoff; transitive S1 included)
**Status:** done
**Conflict group:** Verification summary/view owner, `tools/shadow-*` read-only consumers, and `tools/quality-gate.mjs` read-only views are one-owner-at-a-time; 03 must not change W4 shadow/gate/run-subagent logic or receipt/cache format, and must not edit S1 fixtures or upstream owners. Dependency 01 is a contract handoff, not file permission; serialize with 02/04–06/10 on shared presentation paths and timed/full-suite runs.

## Scope
Implement read-only verification transparency (W6-R2) over real owner outputs: `tools/quality-gate.mjs` receipts/summary/results/counts and `require_executed_tests`, `run-subagent-tests.mjs` exact counts, and explicit `tools/shadow-verification.mjs --stage final_gate --json` report (`full`/`shadow`/`counts`/`drift`) with W4 tests. Add read-only W6 summary fixtures/views only; no new receipt/cache format or count engine. Separate fresh executed steps/tests from cached reused counts/hits, identify step/group status, and state full-uncached fallback reasons; unknown/partial/truncated/timeout/cancelled/not-run is explicit, never fresh/pass/zero. `require_executed_tests` stays gate/W4-enforced on cached receipts; UX never accepts rejected hits or alters verdicts. Normal gate receipts (`<gitDir>/quality-gate-receipts.json`) and explicit shadow proposal output stay distinct: shadow is always proposal-only (`authoritative: false`, `selection.enabled: false`, `reuseEnabled: false`) with deterministic proposed rank and `simulated-proposed-hit` only, never counted cached/fresh/reused, no skips/cache reuse/cache writes/write approvals; the full gate alone is authoritative and still executes. Shadow `stop`/`fallback` reasons are disclosed while the full gate remains authoritative; absent/unauthorized shadow/incremental output shows full uncached execution or `unavailable`, never delta/cache. There is no landed delta/reuse engine to fall back from: the existing full gate/`--no-cache` is the only full path, and `--no-cache` is not write-free (only the shadow CLI has the write-free gitDir boundary). Supplemental `supplemental.test.mjs` stays outside `final_gate` and is never counted as covered by a green gate.

## Exclusions
No new receipt/cache format, count engine, delta/reuse engine, selection/skips/cache writes/write approvals, or shadow-as-enforced-proof; no claiming `--no-cache` write-free; no merging supplemental into `final_gate`; no accepting stale/failing proof or altering verdicts; no duplicate suite counts, env/secret leaks, default promotion, live provider/network, or W4 owner rewrite.

## Acceptance criteria
- [x] Verification views separate fresh executed steps/tests counts from cached reused counts/hits, identify step/group status, and state the full-uncached fallback reason.
- [x] Unknown/partial/truncated/timeout/cancelled/not-run is explicit and never fresh/pass/zero; `require_executed_tests` remains gate/W4-enforced on cached receipts and UX never accepts rejected hits or alters verdicts.
- [x] Normal gate receipts and explicit shadow proposal output are distinct; shadow is always proposal-only (`authoritative: false`, `selection.enabled: false`, `reuseEnabled: false`), simulated hits are labeled `simulated-proposed-hit` and never counted cached/fresh/reused, no skips/cache writes/write approvals occur, and the full gate remains authoritative and still executes.
- [x] Shadow `stop`/`fallback` reasons are disclosed; absent/unauthorized shadow/incremental output shows full uncached execution or `unavailable`, never delta/cache; no invented delta fallback; `--no-cache` is not claimed write-free; supplemental stays separate and is never counted from a green gate.
- [x] Negative cases reject cached/simulated counted or labeled fresh, unknown/partial/timeout/truncated/cancelled/not-run as zero/pass, missing shadow as optimization, shadow as enforced proof, omitted fallback reason, duplicate suite counts, env/secret leak, parallel receipt/cache format, accepting stale/failing proof, claiming `--no-cache` write-free, and inventing fallback engines.
- [x] Planned W6 synthetic report fixtures cover fresh/cached/simulated/unknown/partial/timeout/truncated/cancelled/not-run/unavailable using isolated temp repos only.

## Failure conditions
Any unmet criterion or exclusion above fails the ticket.

## Validation
Existing at `3006b06`:
```sh
node --test tools/quality-gate.test.mjs tools/run-subagent-tests.test.mjs
node --test .pi/extensions/subagent/test/presentation/human-progress.test.ts
node tools/shadow-verification.mjs --help
node --test tools/bench/supplemental/supplemental.test.mjs
```
Planned W6 fixtures (add before claiming R2 done): synthetic reports for fresh/cached/simulated/unknown/partial/timeout/truncated/cancelled/not-run/unavailable; no W6 fixtures exist at `3006b06`.

Manual (isolated temp repo): run `node tools/quality-gate.mjs --stage final_gate --no-cache` (fresh, writes possible), then cached repeat/receipt comparison, and explicit `node tools/shadow-verification.mjs --stage final_gate --json` (proposal-only, write-free gitDir boundary); reconcile rendered summary with raw `[summary]`/`[counts]`/`full`/`shadow`, verify simulated≠cached/fresh, absent/preseeded `<gitDir>` bytes unchanged only in the shadow lane, `git status --short` clean of unintended writes; run supplemental separately when reporting supplemental coverage.

## Evidence

- **Delivered (read-only presentation only):** `tools/verification-view.mjs` projects real `tools/quality-gate.mjs` summary/results/counts, explicit `tools/shadow-verification.mjs` reports, and `{ gate, shadow }` envelopes without mutating inputs, writing stores/receipts, executing commands, or inventing a delta/reuse engine. `tools/verification-view.fixtures.mjs` supplies compact synthetic fixtures for fresh/cached/simulated/unknown/partial/timeout/truncated/cancelled/not-run/unavailable plus negative/secret/stale/duplicate/rejected cases. `tools/quality-gate.mjs` and `tools/shadow-verification.mjs` gained only opt-in `--verification-view` presentation using the shared formatter; default human output, existing `[summary]`/`[counts]`/`[full]`/`[shadow]`/`[drift]` lines, and JSON output stay unchanged (no default view wall, no new JSON fields).
- **Interrupted-work fixes:** fixed the three failing `tools/verification-view.test.mjs` expectations at the real seam: cached line now places `hits`/`tests` before the reused/not-fresh marker, omitted fallback reason is disclosed on the fallback line (`reasons=omitted/unknown`), and rejected/stale cached proof no longer zero-fills fresh totals (unknown/null, never fresh/zero). Removed duplicated fallback-target/count-field constants in favor of owner imports (`shadow-impact.mjs`, `shadow-counts.mjs`), shared availability/limits/detail rendering helpers, and reduced `verification-view.mjs` from ~1119 to ~985 lines and fixtures from ~865 to ~497 lines without dropping verification coverage. `tools/quality-gate.test.mjs` statically imports `verification-view.test.mjs` so the new suite is discoverable in the top-level gate test.
- **Red -> green:** before the fixes `node --test tools/verification-view.test.mjs` was 23 pass / 3 fail; after the fixes it is 26 pass / 0 fail. Negative invariants cover cached-as-fresh, simulated counted fresh/cached, shadow authoritative/selection/reuse, missing full gate, omitted fallback reason, invented fallback engine, rejected cached hits, stale/failing proof, duplicate step counts, absent/unauthorized input, secret/raw-output redaction and 32-column wrapping, and static absence of fs/child_process/network/parallel-receipt strings in the viewer.
- **Authority repair (W6-VIEW-SHADOW-AUTHORITY, P2):** shadow full-gate authority now requires affirmative, consistent `stop.fullGateExecuted === true` and `fallback.fullGateExecuted === true`; omitted/partial proof is rejected as `full-gate-execution-missing` and conflicting proof as `full-gate-execution-conflict` (+ `full-gate-not-executed`), yielding `unavailable` with `fullGateAuthoritative: false` and no `authority: full gate authoritative` line. Normal quality-gate path and real shadow reports keep affirmative authority; rendering derives the authority line from `fullGateAuthoritative` instead of asserting it unconditionally. Added `shadowMissingFullGateProof`, `shadowPartialFullGateProof`, and `shadowConflictingFullGateProof` fixtures plus positive checks for the gate and shadow fixtures. Red: `node --test tools/verification-view.test.mjs` = 26 pass / 1 fail (new authority test failed on `shadowMissingFullGateProof` returning available). Green: `node --test tools/verification-view.test.mjs` = 27 pass / 0 fail; `node --test tools/verification-view.test.mjs tools/quality-gate.test.mjs` = 208 pass / 0 fail; `git diff --check` clean.
- **Focused checks (base revision `3006b06fa8c7f2db3d775322f1be515c710d2d6d`, no full gate/live/profile writes):**
  - `node --test tools/verification-view.test.mjs` -> 26 pass, 0 fail (includes isolated tiny temp-repo fresh/cached gate vs shadow write-free boundary reconciliation and opt-in CLI contract).
  - `node --test tools/quality-gate.test.mjs` -> 180 pass, 0 fail (also runs imported shadow suites and `verification-view.test.mjs`).
  - `node --test tools/verification-view.test.mjs tools/run-subagent-tests.test.mjs` -> 49 pass, 0 fail.
  - `node --test .pi/extensions/subagent/test/presentation/human-progress.test.ts` -> 16 pass, 0 fail.
  - `node --test tools/bench/supplemental/supplemental.test.mjs` -> 18 pass, 0 fail (run separately; remains outside `final_gate`).
  - `node tools/shadow-verification.mjs --help` -> exit 0, documents `--verification-view` proposal-only CLI.
  - `git diff --check` -> clean; no commits/pushes. `git status --short` shows only assigned verification-view/gate/shadow presentation + ticket 03 changes.
- **Limitations:** verification is fixture/synthetic plus one tiny isolated temp repo; no full repository `quality-gate.mjs --stage final_gate` run here (bounded task excludes full gates), no live providers/network/real profiles, and no native PTY/accessibility manual sweep beyond 32-column line-bound assertions. Default CLI output intentionally remains free of `[view]` unless `--verification-view` is passed; supplemental remains separate and is never counted as gate-covered.
