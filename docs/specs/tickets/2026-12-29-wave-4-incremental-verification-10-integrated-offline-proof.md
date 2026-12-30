---
id: "wave4-10"
status: done
blocked-by: []
---

# wave4-10: Prove R1–R10 together offline on one pinned revision

**Parent:** [Wave 4 incremental verification planning specification](../2026-12-29-wave-4-incremental-verification.md)
**Requirements:** W4-R1, W4-R2, W4-R3, W4-R4, W4-R5, W4-R6, W4-R7, W4-R8, W4-R9, W4-R10, W4-F1, W4-F2, W4-F3
**Blocked by:** None (wave4-08, wave4-09, wave4-11, wave4-12, and wave4-13 resolved)
**Status:** done (shadow-only disposition; no reuse/cache-write approval)
**Conflict group:** all shared wave4 paths: `tools/quality-gate.mjs`, `tools/run-subagent-tests.mjs`, `.agent/quality.yaml`, orchestrator strict/review signoff files, canonical tests, and docs/spec (serialize final integration and timed runs; preserve evidence)

## Scope
Integrate accepted wave4-01–09 and wave4-11–13 changes on one pinned revision and run the end-to-end offline proof covering R1–R10: shadow/full invariance, prioritization separated from selection/caching, conservative old/new closure with unknown fallback, deterministic launcher group plan and fingerprints, trusted storage/integrity, sanitized environment isolation, exact counts and honest statuses, mutations/stop/fallback/rollback, strict final signoff regression, and no weakened gates/defaults/unauthorized adoption. Keep isolated temporary-repo comparisons and write-free shadow runs distinct from a separate pinned actual uncached integration `final_gate` (`--no-cache`): shadow/comparison runs leave candidate gitDir env-key/receipt/lock/quarantine bytes unchanged, while the actual `--no-cache` `final_gate` is not write-free and may write legacy env-key/receipt/lock/quarantine bytes. Segregate each lane's evidence and gitDir/tree snapshots, and do not treat legacy receipt writes or any cached count as new reuse. Keep integration, verification, and independent security review in separate agents; serialize timed runs; no rollout. Preserve evidence, record revision/commands/results/host load/limitations, and confirm no new reuse, shadow writes to candidate `.git`, or default changes; no default promotion, release, or rollout is claimed.

## Exclusions
No rollout, release, default promotion, new user-facing settings, new reuse or reusable cache writes, or shadow writes to candidate `.git`; no claiming `--no-cache` is write-free or treating its legacy receipt writes as new reuse; no conflating isolated comparison/shadow evidence or snapshots with the separate pinned actual uncached `final_gate`; no live spend, network, credentials, or matched benchmark; no supplemental merge into `final_gate`; no wrapper test logic; no gate/timeout/policy/permission/worker-ceiling/review/security weakening; no Wave 5/6 implementation, P0 reopening, or stale/multiple-HEAD evidence.

## Acceptance criteria
- [x] Preserve the original W4-F1–F3 fixture evidence separately. Revalidate all three on the pinned final candidate, compare execution, exit status and fresh counts with the uncached control, and record independent security review. A green gate alone cannot close these findings.
- [x] One pinned revision/HEAD records all canonical R1–R10 tests and fixtures, isolated temporary-repo comparisons and write-free shadow runs (no candidate gitDir env-key/receipt/lock/quarantine writes), and a separate pinned actual uncached `final_gate` (`--no-cache`); fresh, simulated, unknown, cancelled, and separate supplemental counts reconcile with raw results, with cached counts only in isolated fixtures or separately authorized (no new reuse).
- [x] Isolated comparison/shadow evidence and the separate actual uncached `final_gate` evidence and gitDir/tree snapshots are segregated; the actual `--no-cache` run's possible legacy env-key/receipt/lock/quarantine writes are recorded separately as legacy, not shadow write-free proof or new reuse.
- [x] Separate integration, verification, and independent security review outcomes are recorded; timed runs are serialized; blocking findings are fixed or disproved with supporting evidence before completion.
- [x] Defaults/gates/policy/worker ceilings/review/security remain unchanged; incremental path stays opt-in shadow-only, rollback verified without deleting evidence; no rollout/release/default promotion/new reuse approval claimed.

## Failure conditions
- Any R1–R10 requirement, canonical suite, import-only wrapper rule, or fail-closed/unknown/fallback behavior is missing; stale/multiple HEAD or hidden failures.
- New actual reuse or reusable cache writes; shadow writes to candidate `.git`; `--no-cache` claimed write-free or its legacy receipt writes treated as new reuse/authorized cache; live spend or network needed; unauthorized rollout/release/default promotion/benchmark/supplemental merge; evidence deleted or limitations omitted.
- Isolated comparison/shadow evidence or snapshots are conflated with the separate pinned actual uncached `final_gate`; integration, verification, and independent security review are combined into one agent or timed runs overlap.

## Validation
```sh
git rev-parse HEAD
node --test tools/shadow-impact.test.mjs tools/shadow-closure.test.mjs tools/shadow-groups.test.mjs tools/shadow-mutations.test.mjs tools/shadow-integrity.test.mjs
node tools/quality-gate.mjs --stage final_gate --no-cache --json
node --test tools/quality-gate.test.mjs tools/run-subagent-tests.test.mjs
node --test .pi/extensions/subagent/test/review-continuity.test.ts .pi/extensions/subagent/test/strict-controller.test.ts
node --test .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/authorization/worker-guardrails.test.ts
node --test tools/bench/supplemental/supplemental.test.mjs
git diff --check && git status --short
```
Validation keeps the two lanes separate: capture pre/post candidate gitDir byte/filename snapshots and tree state for isolated temporary-repo comparisons/write-free shadow runs, and a separate snapshot for the separate pinned actual uncached `final_gate`; the actual `--no-cache` run may write legacy env-key/receipt/lock/quarantine bytes, so record those writes as legacy and never claim that run write-free or new reuse. Keep evidence files/reports segregated.
Manual fixture observations: verify seeded mutation/negative fixtures are caught and clean fixtures pass uncached after fallback/rollback; an untracked-content edit changes strict final proof while group closure stays unchanged; reports separate fresh/simulated/unknown/cancelled counts and sanitized findings; isolated comparison/shadow runs leave candidate `.git` env-key/receipt/lock/quarantine bytes unchanged; the separate actual uncached `final_gate` snapshot records any legacy key/receipt/lock/quarantine writes separately; `.agent/quality.yaml` and defaults are unchanged; supplemental is listed separately and not covered by a green `final_gate`.

## Evidence

- **Pinned candidate:** HEAD `290a3a064dd15576d5c60ecf2a2d5897dce30dd8`, dirty tree hash `3fd18931b556d8309149b54266aa908def598d536486865052c58edd99af1e5d` (`3fd18931b556`), captured before ticket metadata reconciliation; before/after identity match for HEAD, status, diff, tree, and `.agent/quality.yaml`. Evidence is under `/tmp/wave4-verify-20261230T093916Z`.
- **Integrated verification:** `node tools/branch-base.mjs` reported HEAD exactly `origin/dev` (`290a3a0`); `git diff --check` exited 0. Shadow suite passed 100/100; strict/review-continuity 44/44; policy/worker-guardrails 37/37; gate/launcher 177/177; supplemental 13/13 separately (not merged into `final_gate`). Targeted probes exited 0 with `failures: []`, revalidating W4-F1–F3 on the pinned candidate with prior attempt/pre-fix logs preserved separately per the verification report.
- **Separate uncached final gate:** `timeout 900 node tools/quality-gate.mjs --stage final_gate --no-cache --json` exited 0 after 425s: 9/9 required steps fresh, 0 cached, 3115 observed tests/pass, 0 fail/timeout/cancelled, `exact.reconciliation.ok: true`, 4 unknown-count lint steps reported honestly, and `pi-subagent-tests` `outputTruncated: true`.
- **Segregated snapshots:** Shadow lane candidate `.git` legacy entries stayed byte-identical before/after (`quality-gate-env-key` SHA `e96ad…`; `quality-gate-receipts.json` SHA `c78e…`; top-level names unchanged). The separate actual uncached `final_gate` lane changed legacy receipts (`c78e…` → `0e8e…`, mode `0600` → `0664`); recorded separately as a legacy gate write, not shadow write-free proof or new reuse.
- **Review/security/limitations:** Integration/verification was recorded by `d390f2fb-0922-47a0-9086-73afb77934f6`; independent review by `25368b4d-833a-473d-8b52-c336a7b0a33a`; independent security disposition by `c9d2fd2c-e727-4640-829a-411c36f3cb09` is shadow-only and not reuse/cache-write approval. Timed lanes recorded host load (~0.5–2.0 loadavg; final gate after load `1.96 4.33 2.83`) with no timing comparison claimed. No rollout, release, default promotion, new reuse, or supplemental merge is claimed; the actual final gate's legacy receipt writes are not new reuse.
