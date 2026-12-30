---
id: "wave5-02"
status: blocked
blocked-by: ["wave5-01"]
---

# wave5-02: Evidence-first debugging and TDD

**Parent:** [Wave 5 native engineering workflows specification](../2026-12-29-wave-5-native-engineering-workflows.md)
**Requirements:** W5-R2
**Blocked by:** [wave5-01](2026-12-29-wave-5-native-engineering-workflows-01-reuse-adapted-skills-locks-provenance.md)
**Status:** blocked
**Conflict group:** Universal one writer per shared path across ALL wave5 tickets (wave5-01–10), including explicit overlaps 01 vs 09 and 06 vs 02/07; serialize shared doc/guidance/test edits, timed/bench runs, and final integration. Paths: `skills/tdd`, `skills/diagnosing-bugs`, `skills/prove-it-works`, `docs/harness/workflow-schema.md` reference, `AGENTS.md`, `instructions/AGENTS.md`, injected guidance/verification tests

## Scope
Add evidence-first guidance only (W5-R2) in skill bodies, `AGENTS.md`, and installed `instructions/AGENTS.md`: `diagnosing-bugs` for red deterministic bug/flake/regression loops, `tdd` for smallest failing public-seam test -> red for asserted reason -> minimal pass -> widen, and `prove-it-works` for revert-fails where practical else `not_run`+reason. Record command/observation, failing-before, passing-after, revision; redact secrets; give trivial non-behavioral edits proportional checks. `workflow-schema.md` recipes B/D are descriptive only.

## Exclusions
No hard edit-before-red-test blocker/classifier/router/authority; no prod change before red test without documented impractical-seam exception; no already-passing/unrelated/mock/weak/truncated/timeout/unavailable proof as green; no hidden pre-existing failure/secret leak; no forced ceremony on trivial edits; no default/gate weakening.

## Acceptance criteria
- [ ] Per W5-R2, bug/flake/regression guidance requires `diagnosing-bugs` (pre-edit observation, red deterministic repro, minimize, falsifiable hypotheses, fix or stop/report, real-seam regression).
- [ ] Behavior-change guidance requires `tdd` red-for-asserted-reason/green cycle and records command/observation, failing-before, passing-after, revision; impractical-seam exception only when unavoidable.
- [ ] `prove-it-works` records revert-fails or `not_run`+reason; fail-open/unrelated/already-passing tests are never green; pre-existing failures/secrets reported honestly without leakage.
- [ ] Trivial non-behavioral edits get proportional checks without forced red ceremony; injected guidance (not schema alone) states contract; no new classifier/edit blocker or default/gate change.

## Failure conditions
Any unmet criterion or exclusion above fails the ticket.

## Validation
```sh
node --test .pi/extensions/subagent/test/coding-skills.test.ts .pi/extensions/subagent/test/orchestrator-verify.test.ts
```
Manual: seeded-bug/small-change fixture shows red repro for the asserted reason, minimal fix green, revert-fails, command/revision recorded, secrets redacted; trivial doc/typo fixture has no forced red ceremony; injected guidance rejects weak/truncated/timeout/unavailable/already-passing proof, reports pre-existing failures, and adds no classifier/edit blocker.
