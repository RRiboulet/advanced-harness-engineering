---
id: "wave5-10"
status: blocked
blocked-by: ["wave5-01", "wave5-02", "wave5-03", "wave5-04", "wave5-05", "wave5-06", "wave5-07", "wave5-08", "wave5-09"]
---

# wave5-10: Wave 3 vetoes, Wave 4 shadow/delta fallback, and rollback

**Parent:** [Wave 5 native engineering workflows specification](../2026-12-29-wave-5-native-engineering-workflows.md)
**Requirements:** W5-R1, W5-R2, W5-R3, W5-R4, W5-R5, W5-R6, W5-R7, W5-R8, W5-R9, W5-R10
**Blocked by:** wave5-01, wave5-02, wave5-03, wave5-04, wave5-05, wave5-06, wave5-07, wave5-08, wave5-09
**Status:** blocked
**Conflict group:** Universal one writer per shared path across ALL wave5 tickets (wave5-01–10), including explicit overlaps 01 vs 09 and 06 vs 02/07; serialize shared edits, timed/bench runs, and final integration. Paths: all shared Wave 5 paths and integration branch: rendered/injected guidance/docs/tests, W3 strict/review signoff, W4 shadow, quality-gate/receipt, bench/supplemental (preserve evidence)

## Scope
Integrate accepted leaf outcomes from wave5-01–09 and W5-S7 offline on one pinned candidate for W5-R1–R10 (W5-R10). No live run/authorization/spend is needed. Keep landed W3/W4 contracts and fallback: W3 `runStrictChange` at `290a3a0` keeps exact-candidate closure, bubblewrap verification, write-once evidence/replay and all W5-R10 vetoes (stale/unbound/forged-deferred, drift, replay/isolation/corrupt-evidence/integrity; P3 visible/non-blocking; trusted independent reviewer exact candidate+policy bound evidenced `fixed`/`disproved` resolves; trusted explicit user `acceptReviewFindingsByUser`/`/gate override --accept-findings <id> [...] -- <reason>` only defers visibly and never resolves; forged `deferred` vetoes as `untrusted-user-override`). Legacy default `reviewRevision` omits untracked bytes and is not whole-candidate proof; no default strict/proof downgrade/flip. W4 at `f41b1a8` stays opt-in shadow only (no reuse/selection/skips/cache writes/write approvals); full uncached gate alone decides verdict/exit under normal failure/stop semantics (not guaranteed every test on failure); compare shadow full lane execution order/counts and exit with full uncached gate, including a seeded failure; shadow only proposes deterministic rank/simulated hits with no candidate `<gitDir>` env-key/receipt/lock/quarantine writes; `--no-cache` is not write-free. Future delta/cache requires exact closure, security closure, trusted storage, sanitized isolation, separate explicit approval, else full uncached fallback; delta hit is named-check evidence only; fresh/cached counts separate; supplemental stays separate. Rollback clean/reversible; preserve historical evidence; record revision/results/host load/limitations. Out-of-scope open decisions (ownership carrier, first-claim/sample/stop-promote thresholds, live authorization, W3/W4 interface changes) are recorded as open notes, not blockers or approvals; only in-scope unmet criteria or landed W3/W4 failures block offline integration; do not invent approvals.

## Exclusions
No default strict/proof downgrade/promotion/release/reuse; no report clearing finding/integrity/strict veto; no conflating resolution with deferral or treating trusted user deferral as resolution; no forged `deferred` accepted; no self-review/warn/child report as enforcement; no legacy `reviewRevision` whole-candidate claim; no W4 shadow as reuse/selection/skips/write approval; no `--no-cache` write-free or shadow candidate `<gitDir>` writes; no delta/cache/shadow without closure or as signoff; no skipped full fallback; no cached-as-fresh, secret/untrusted cache, deleted/rewritten evidence/work; no supplemental counted from green `final_gate`; no unauthorized live spend/release/default, new receipt/cache/store/schema, duplicate W3/W4 ownership, irreversible guidance migration, invented approval, or blocking offline integration on live auth/out-of-scope open decisions.

## Acceptance criteria
- [ ] One pinned revision integrates wave5-01–09/W5-S7 offline with observable evidence for W5-R1–R10, dependency/status resolution, truthful unresolved notes, and no default promotion/release/reuse; out-of-scope open decisions recorded, not invented approvals/blockers.
- [ ] Opt-in strict path retains W5-R10 vetoes and resolution/deferral rules (open P0–P2, stale/unbound/forged, replay/isolation/integrity failures; P3 visible/non-blocking; trusted independent reviewer exact candidate+policy bound evidenced `fixed`/`disproved` resolves; trusted explicit user override only defers visibly and never resolves; forged `deferred` label vetoes as `untrusted-user-override`; warn/self-review/child report not proof).
- [ ] Legacy `reviewRevision` untracked-byte gap demonstrated, not whole-candidate proof; no default strict/proof downgrade/flip. W4 remains shadow-only: no reuse/selection/skips/cache writes/write approvals; full uncached gate authoritative under normal failure/stop semantics; shadow full lane matches full uncached execution order/counts and exit, including seeded failure; deterministic rank/simulated hits only; no candidate `<gitDir>` writes; `--no-cache` not write-free.
- [ ] Future delta/cache requires exact closure, security closure, trusted storage, sanitized isolation, separate approval, else full fallback; delta hit named-check evidence only; fresh/cached counts separate; supplemental separate and not covered by green `final_gate`.
- [ ] Two-revision fixture (A blocked, B remediated) shows default untracked-byte gap, strict identity change/vetoes/resolution-and-visible-deferral, byte-identical absent/preseeded shadow snapshots, shadow full lane order/counts/exit comparison incl. seeded failure, separate full uncached fallback; rollback/`git status` clean/reversible, defaults unchanged, evidence intact, offline integration unblocked by live/out-of-scope decisions.

## Failure conditions
Any unmet criterion or exclusion above fails the ticket.

## Validation
```sh
git rev-parse HEAD
node --test .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/review-continuity.test.ts .pi/extensions/subagent/test/strict-controller.test.ts tools/quality-gate.test.mjs tools/shadow-verification.test.mjs tools/shadow-invariance.test.mjs
node --test tools/bench/supplemental/supplemental.test.mjs
node tools/quality-gate.mjs --stage final_gate --no-cache --json
node tools/shadow-verification.mjs --stage final_gate --json
node tools/shadow-verification.mjs --help
node tools/branch-base.mjs
grep -n 'mode: "warn"\|adaptiveGuidance: false' .pi/extensions/orchestrator/delegation.ts
git diff --check && git status --short
```
Manual fixture: compare two revisions (A blocked, B remediated). On the default path show `reviewRevision` omits untracked bytes; on the opt-in strict path show candidate identity changes on untracked byte edit and vetoes stale/omitted/forged-deferred candidates and missing bubblewrap, resolving only with trusted independent reviewer exact candidate+policy bound evidenced `fixed`/`disproved`, while trusted explicit user override only defers visibly and never resolves and forged `deferred` vetoes as `untrusted-user-override`. In an isolated fixture compare absent/preseeded candidate `<gitDir>` before/after the write-free shadow CLI (not `--no-cache`), then run the separate full uncached gate as authoritative fallback and record its writes separately; compare shadow full lane vs full uncached gate execution order/counts and exit, including a seeded failure. Inspect rollback/`git status`; confirm supplemental separate, defaults unchanged, historical evidence intact; record out-of-scope open decisions as open (not blockers/approvals) and confirm no live auth/runs/spend.
