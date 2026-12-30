---
id: "wave5-06"
status: ready
blocked-by: []
---

# wave5-06: Adversarial independent proofs and bounded remediation

**Parent:** [Wave 5 native engineering workflows specification](../2026-12-29-wave-5-native-engineering-workflows.md)
**Requirements:** W5-R6
**Blocked by:** None (W5-S0 complete; W3 opt-in path landed at `290a3a0`)
**Status:** ready
**Conflict group:** Universal one writer per shared path across ALL wave5 tickets (wave5-01–10), including explicit overlaps 01 vs 09 and 06 vs 02/07; serialize shared doc/guidance/test edits, timed/bench runs, and final integration. Paths: `.pi/extensions/orchestrator/{review-findings,delegation,gate}.ts`, review pipeline/prompts, `skills/review-change`, `skills/interrogate`, `skills/prove-it-works`, `docs/harness/reviews.md`, strict/review-continuity tests (W3/W4 owners keep their contracts)

## Scope
Keep one review pipeline and author-independent proof, finding-lineage, bounded remediation, and security contracts (W5-R6). High-risk/security/complex/requested work uses read-only `reviewer`/`security-reviewer`, `interrogate` (2–3 adversaries + dedup verifier), or `/review`; `prove-it-works` stays author-only. Findings retain concrete proof, stable ID, severity, original evidence/revision, disposition; unverified leads stay separate; confirmed findings block; parent remediates root cause with tests/evidence and revalidates exact final candidate; `fixed`/`disproved` needs support; open P0–P2 block until evidenced resolution or explicit `/gate override --accept-findings <id> [...] -- <reason>`; no downgrade/omission/erasure. Caps: `attemptCap` 3, `loopAttemptCap` 3, `settleAttemptCap` 2, plan `retries`; cap/stall/flaky/unavailable/timeout/truncation escalates with remaining findings/evidence. Sensitive diffs require `security-reviewer`; cross-family optional via existing role override; no unchanged-diff re-review or reviewer recursion. Opt-in W3 strict closure/vetoes are absolute; legacy `reviewRevision` omits untracked bytes and is not whole-candidate proof; no default change.

## Exclusions
No new role/ledger/pipeline; no self-review clearing, omitted finding vanishing, downgraded/relabelled/erased severity, unresolved risk without exact override syntax, clearing on timeout/truncation/unavailable/cap, unbounded loops/blind retries, reviewer recursion, gratuitous second reviewer, skipped `security-reviewer`, unproven delta/cache/shadow as proof, claiming strict closure on legacy/default paths, warn/enforce/default/ceiling change, or required cross-family model.

## Acceptance criteria
- [ ] Author-independent read-only review (`reviewer`/`security-reviewer`, `interrogate`, or `/review`) for high-risk/security/complex/requested work; `prove-it-works` author-only; sensitive diff requires `security-reviewer`; cross-family optional; no unchanged-diff re-review or reviewer recursion.
- [ ] Findings preserve proof, stable ID, severity, original evidence/revision, disposition; unverified leads separate; confirmed findings block; omission/downgrade/erasure never clears; `fixed`/`disproved` supported on exact final candidate; open P0–P2 block until evidenced resolution or exact override syntax.
- [ ] Cap/stall/flaky/timeout/truncation/unavailable stops/escalates with remaining findings/attempts/evidence; caps remain `attemptCap` 3, `loopAttemptCap` 3, `settleAttemptCap` 2, plan `retries`; fail-open statuses never clear.
- [ ] Opt-in W3 strict path keeps exact-candidate closure, bubblewrap verification, write-once evidence/replay, stale/unbound/forged-deferred vetoes; legacy `reviewRevision` untracked-byte gap acknowledged; self-review/warn/child/delta/cache/shadow never proof; no default proof/strict downgrade.

## Failure conditions
Any unmet criterion or exclusion above fails the ticket.

## Validation
```sh
node --test .pi/extensions/subagent/test/review-continuity.test.ts .pi/extensions/subagent/test/orchestrator-gate.test.ts
```
Manual high-risk seeded diff: finding blocks across passing/omitting review and a new head until evidenced fix/disproof or explicit `--accept-findings`; cap escalates with remaining findings and no silent pass; unchanged diff produces no second review; sensitive diff requires `security-reviewer`. Inspect opt-in strict vetoes and the legacy `reviewRevision` untracked-byte gap; confirm no new role/ledger, default change, or proof downgrade.
