---
id: "wave5-02"
status: done
blocked-by: []
---

# wave5-02: Evidence-first debugging and TDD

**Parent:** [Wave 5 native engineering workflows specification](../2026-12-29-wave-5-native-engineering-workflows.md)
**Requirements:** W5-R2
**Blocked by:** None (wave5-01 done)
**Status:** done
**Conflict group:** Universal one writer per shared path across ALL wave5 tickets (wave5-01–10), including explicit overlaps 01 vs 09 and 06 vs 02/07; serialize shared doc/guidance/test edits, timed/bench runs, and final integration. Paths: `skills/tdd`, `skills/diagnosing-bugs`, `skills/prove-it-works`, `docs/harness/workflow-schema.md` reference, `AGENTS.md`, `instructions/AGENTS.md`, injected guidance/verification tests

## Scope
Add evidence-first guidance only (W5-R2) in skill bodies, `AGENTS.md`, and installed `instructions/AGENTS.md`: `diagnosing-bugs` for red deterministic bug/flake/regression loops, `tdd` for smallest failing public-seam test -> red for asserted reason -> minimal pass -> widen, and `prove-it-works` for revert-fails where practical else `not_run`+reason. Record command/observation, failing-before, passing-after, revision; redact secrets; give trivial non-behavioral edits proportional checks. `workflow-schema.md` recipes B/D are descriptive only.

## Exclusions
No hard edit-before-red-test blocker/classifier/router/authority; no prod change before red test without documented impractical-seam exception; no already-passing/unrelated/mock/weak/truncated/timeout/unavailable proof as green; no hidden pre-existing failure/secret leak; no forced ceremony on trivial edits; no default/gate weakening.

## Acceptance criteria
- [x] Per W5-R2, bug/flake/regression guidance requires `diagnosing-bugs` (pre-edit observation, red deterministic repro, minimize, falsifiable hypotheses, fix or stop/report, real-seam regression).
- [x] Behavior-change guidance requires `tdd` red-for-asserted-reason/green cycle and records command/observation, failing-before, passing-after, revision; impractical-seam exception only when unavoidable.
- [x] `prove-it-works` records revert-fails or `not_run`+reason; fail-open/unrelated/already-passing tests are never green; pre-existing failures/secrets reported honestly without leakage.
- [x] Trivial non-behavioral edits get proportional checks without forced red ceremony; injected guidance (not schema alone) states contract; no new classifier/edit blocker or default/gate change.

## Failure conditions
Any unmet criterion or exclusion above fails the ticket.

## Validation
```sh
node --test .pi/extensions/subagent/test/coding-skills.test.ts .pi/extensions/subagent/test/orchestrator-verify.test.ts
```
Manual: seeded-bug/small-change fixture shows red repro for the asserted reason, minimal fix green, revert-fails, command/revision recorded, secrets redacted; trivial doc/typo fixture has no forced red ceremony; injected guidance rejects weak/truncated/timeout/unavailable/already-passing proof, reports pre-existing failures, and adds no classifier/edit blocker.

## Evidence

- **Red before guidance:** added class-level guidance regressions to `.pi/extensions/subagent/test/coding-skills.test.ts`; before edits `evidence-first guidance` failed on missing recorded revision/command-observation/failing-before/passing-after, missing `/skill:prevent-recurrence`, and incomplete fail-open/trivial wording.
- **Fixed:** updated `skills/diagnosing-bugs`, `skills/tdd`, and `skills/prove-it-works` (pre-edit observation, deterministic red repro/minimize/falsifiable hypotheses, real-seam regression, records with revision/command-observation/failing-before/passing-after and secret redaction, `not_run`+reason revert proof, fail-open results never green, pre-existing failures reported, proportional trivial checks) plus injected `AGENTS.md`/`instructions/AGENTS.md`; kept `workflow-schema.md` recipes B/D descriptive only.
- **Manual seeded fixture (revision `3afc6d9`):** temp `.artifacts/wave5-02-fixture` seeded bug failed with `actual: 2, expected: 3` (red exit 1), minimal fix passed 1/0 (green exit 0), revert failed again 0/1 (exit 1); trivial doc typo changed one line with diff check only and no forced red ceremony; fixture output contained no secrets. Existing verify tests confirm weak/zero-test/truncated/timed-out/unavailable fail-open results are never passes.
- **Green:** `node --test .pi/extensions/subagent/test/coding-skills.test.ts .pi/extensions/subagent/test/orchestrator-verify.test.ts` → 54 pass, 0 fail; `python3 scripts/validate.py` → `ok: 31 skills (16 model-invoked, 15 user-invoked)`; `git diff --check` clean. No classifier, edit-before-red blocker, default, gate, lock, or manifest change.
