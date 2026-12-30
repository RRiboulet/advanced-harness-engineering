---
id: "wave6-10"
status: ready
blocked-by: ["wave6-09"]
---

# wave6-10: Integrated offline proof and reversible rollout (S7)

**Parent:** [Wave 6 developer experience planning specification](../2026-12-29-wave-6-developer-experience.md)
**Requirements:** W6-R8 (integrated proof; consumes R1–R7)
**Blocked by:** wave6-09 (transitively covers wave6-01–08 and all W6 requirements; integration starts only after the R7 matrix)
**Status:** ready
**Conflict group:** One recorded integration branch/HEAD is one-owner-at-a-time; 10 owns integration/rollback evidence and fixtures only and must not edit/duplicate W3/W4/W5 owners or other tickets' paths in parallel. Dependency 09 is a handoff, not file permission; serialize final branch-base, focused suites, `final_gate --no-cache`, explicit shadow CLI, supplemental, and rollback checks with all other tickets; preserve historical evidence and concurrent work.

## Scope
Integrate accepted W6-R1–R7 outcomes and W6-S7 offline evidence on one recorded branch/HEAD without duplicating owner stores; read shared outputs from owners. Defaults/opt-ins remain unchanged unless separate recorded owner approval exists: `mode: "warn"`, `adaptiveGuidance: false`, exact `PI_HARNESS_ADAPTIVE=1`, strict opt-in `runStrictChange`, explicit shadow CLI, wave2-13 unapplied. W6 is read-only projections/guided entry only—no route/install/default/schema promotion; rollout is per separately approved slice. Rollback is explicit and reversible: unset `PI_HARNESS_ADAPTIVE`, stop invoking `shadow-verification.mjs`, revert the feature commit, restore existing settings/delegation config from private backups, or leave wave2-13 patch unapplied; no destructive migration or deleted evidence; clean fixture passes and a seeded fault still fails the full uncached gate after rollback. Focused checks, branch-base, and integrated quality gate run on the same HEAD recording revision/commands/results/host load (where timing matters)/failures/limitations with no hidden failures or cells. Keep W3 exact contracts/paths (`strict-controller.ts`/`strict-readiness.ts`/`review-findings.ts`), W4 proposal-only shadow distinction, W5 guidance-as-guidance, and privacy/redaction intact. Supplemental `tools/bench/supplemental/supplemental.test.mjs` stays outside `.agent/quality.yaml` `final_gate`, is run separately, and is never counted as gate-covered. Roadmap status moves only with exits/evidence (`ONB-01` stays Done; `ONB-02`–`05` only via separate exact approval/exit evidence; `BENCH-01` remains In progress without live auth); W3/W4/W5 actual code evidence overrides stale roadmap labels. No live provider/network spend is required or made by W6 verification.

## Exclusions
No live provider/network spend, credentials, or real-profile writes; no route/install/default/schema promotion; no new/duplicate verdict/receipt/cache/workflow/budget/recovery/preference/onboarding store; no destructive migration/lost evidence; no stale/multiple-HEAD evidence; no hidden failures/unrun checks; no claiming package/platform/live results from simulation; no counting supplemental from a green gate; no roadmap status without exits; no requiring live spend for offline verification; no inventing a W4 delta fallback or promoting shadow as enforced proof.

## Acceptance criteria
- [ ] One recorded branch/HEAD integrates wave6-01–09 read-only outcomes with observable evidence for W6-R1–R8 and no duplicate verdict/receipt/cache/workflow/budget/recovery/preference/onboarding store; shared owner outputs consumed read-only.
- [ ] Defaults/opt-ins unchanged (`mode: "warn"`, `adaptiveGuidance: false`, exact `PI_HARNESS_ADAPTIVE=1`, strict opt-in `runStrictChange`, explicit shadow CLI proposal-only with `authoritative: false`/`selection.enabled: false`/`reuseEnabled: false`, wave2-13 unapplied); no route/install/default/schema promotion; roadmap moves only with separate exact exits/evidence (`ONB-01` stays Done; `ONB-02`–`05` remain Planned absent exact approval/exit; `BENCH-01` remains In progress without live auth); W3/W4/W5 code evidence overrides stale labels.
- [ ] Rollback in disposable worktree: unset `PI_HARNESS_ADAPTIVE`, stop invoking shadow, revert feature commit, restore existing config backups; no destructive migration/deleted evidence; clean fixture passes and seeded fault still fails the full uncached gate after rollback; defaults/evidence intact.
- [ ] Fresh `final_gate --no-cache` (not write-free) and explicit shadow CLI (proposal-only write-free gitDir boundary) recorded separately with full gate authoritative; supplemental `supplemental.test.mjs` stays outside `final_gate`, runs separately, and is never counted gate-covered; privacy/redaction and offline no-live-spend maintained.
- [ ] Negative cases reject duplicate/competing engines or stores, promoting default/flag/install/schema candidate without approval, weakening safety/verification/review, destructive migration/lost evidence, stale/multiple-HEAD evidence, claiming package/platform/live results from simulation, hiding failed/unrun checks, counting supplemental from a green gate, roadmap status without exits, requiring live spend for offline verification, and inventing a W4 delta fallback.
- [ ] Planned W6 integration/rollback fixtures/evidence template added before claiming done; all existing checks recorded on the same HEAD with failures/limitations explicit.

## Failure conditions
Any unmet criterion or exclusion above fails the ticket.

## Validation
Existing at `3006b06`:
```sh
node tools/branch-base.mjs
node --test .pi/extensions/subagent/test/presentation/*.test.ts .pi/extensions/subagent/test/onboarding-*.test.ts
node --test .pi/extensions/subagent/test/orchestrator-gate.test.ts .pi/extensions/subagent/test/review-continuity.test.ts .pi/extensions/subagent/test/strict-controller.test.ts .pi/extensions/subagent/test/uce-08-bounded-worker-recovery.test.ts .pi/extensions/subagent/test/orchestrator-redaction-review.test.ts .pi/extensions/subagent/test/rpc/rpc-stream-redaction.test.ts .pi/extensions/subagent/test/takeover-scoped-delivery.test.ts .pi/extensions/subagent/test/git-checkpoint.test.ts .pi/extensions/subagent/test/orchestrator-advisor.test.ts .pi/extensions/subagent/test/session-cost.test.ts .pi/extensions/subagent/test/session-cost-usage.test.ts .pi/extensions/subagent/test/session-cost-lifecycle.test.ts .pi/extensions/subagent/test/session-cost-review-regressions.test.ts
node --test tools/quality-gate.test.mjs tools/run-subagent-tests.test.mjs
node tools/quality-gate.mjs --stage final_gate --no-cache
node tools/shadow-verification.mjs --stage final_gate --json
node --test tools/bench/supplemental/supplemental.test.mjs
grep -n 'mode: "warn"\|adaptiveGuidance: false' .pi/extensions/orchestrator/delegation.ts
git apply --check docs/specs/fixtures/wave2-13-install-route-candidate/alignment.patch
git status --short && git diff --check
```
Planned W6 integration/rollback fixtures/evidence template (add before claiming done); existing commands above run on the same recorded HEAD and are not write-free for `final_gate --no-cache`.

Manual: in a disposable worktree unset `PI_HARNESS_ADAPTIVE`, stop invoking shadow, revert the feature commit, restore config backups; confirm defaults/evidence intact and a seeded fault still fails the full uncached gate; record revision/commands/results/host load/failures/limitations, branch-base correctness, shadow proposal-vs-full-gate separation, supplemental separate run, and no live provider/network/credential spend.

## Evidence template (wave6-10)

- **Revision/scope:** candidate HEAD (actual SHA), branch, intended-file scope, clean/staged status, and whether only the proof ticket remains unstaged.
- **Branch-base and hygiene:** `node tools/branch-base.mjs` classification; `git diff --check`/`git diff --cached --check`; defaults/route/unapplied wave2-13 checks.
- **Focused checks:** exact ticket-10 grouped commands, exit codes, test counts, host load, failures/limitations.
- **Integrated full gate:** `node tools/quality-gate.mjs --stage final_gate --no-cache` (fresh, not write-free), exact executed/fresh vs cached counts, 9/9 step outcomes, exit code, elapsed time, host load, log path, truncation/unknown-count limitations.
- **Shadow verification (separate):** `node tools/shadow-verification.mjs --stage final_gate --json` (proposal-only write-free gitDir boundary), full lane authority/exit, shadow simulation vs fresh/cached separation, drift, elapsed time, host load, log path.
- **Supplemental (separate):** `node --test tools/bench/supplemental/supplemental.test.mjs` result; explicitly outside `final_gate` and not gate-covered.
- **Rollback proof:** disposable clone path from local candidate HEAD, unset `PI_HARNESS_ADAPTIVE`, shadow not invoked, candidate revert, restored config backups, clean fixture pass and seeded-fault full uncached gate still failing; no real profiles/provider/network touched.
- **Unrun/limitations:** unrun native hosts/PTY/provider/live paths, any failures not retried, no push/PR/review/strict-readiness/release/default promotion claim.
