---
id: "wave5-09"
status: done
blocked-by: []
---

# wave5-09: Adaptive proportionality: no mandatory delegation or ceremony

**Parent:** [Wave 5 native engineering workflows specification](../2026-12-29-wave-5-native-engineering-workflows.md)
**Requirements:** W5-R9
**Blocked by:** None (waves 01-08 complete; standalone scenario matrix, not integrated proof)
**Status:** done
**Conflict group:** Universal one writer per shared path across ALL wave5 tickets (wave5-01–10), including explicit overlaps 01 vs 09 and 06 vs 02/07; serialize shared doc/guidance/test edits, timed/bench runs, and final integration. Paths: rendered/injected guidance (`AGENTS.md`, `instructions/AGENTS.md`, manifest/prompts), `docs/harness/workflow-schema.md`, delegation/policy/mode tests

## Scope
Standalone proportionality scenario matrix (W5-R9), not integrated proof (wave5-10 owns integration). Update/verify rendered/injected guidance, skill triggers, and mode/policy tests (including Wave 2.1 direct-first matrix) so complexity/risk selects the lightest sufficient workflow and reassesses as evidence arrives: trivial/known-file/typo/comment/docs/QA stays direct with proportional check and no worker/spec/ticket/design/review; bounded behavior/bugs use matching `tdd`/`diagnosing-bugs`/`prove-it-works` directly or optional worker; design only at ambiguity/boundary; complex/multi-unit/high-risk may use disjoint delegation/independent proofs. Selection is model judgment from skill descriptions/schema, never deterministic regex/router/authority; turn classification advisory. Preserve `warn` default, `adaptiveGuidance: false`, `enforce`/`off`/direct bypasses, discovery budgets, worker ceilings, `security-reviewer`, quality gates, mandatory safety/verification/review; measure small-task overhead under `PERF-01`/`BENCH-03`; `workflow-schema.md` stays descriptive/not auto-loaded.

## Exclusions
No forced worker/spec/ticket/multi-stage/independent review for typo/simple known-file work; no mandatory user-only invocation, delegation for all edits, or delegation/spec/design ceremony for simple work; no deterministic classifier/router/authority; no warn/adaptive default change without approval; no weakened security/review/verification; no new engine/config; no `PERF-01` met claim without measurement; no lock/NOTICE change; no integrated-proof claim.

## Acceptance criteria
- [x] Scenario matrix covers: typo/trivial -> direct/proportional, zero workers/specs/proofs; bounded bug -> direct evidence-first or optional worker, no design ceremony; complex persisted format -> design/blast-radius + optional disjoint delegation/proof; high-risk security diff -> mandatory `security-reviewer`/proof; reassessment as complexity drops observable.
- [x] Trivial/known-file/comment/docs/QA stays direct; bounded behavior/bugs use matching TDD/diagnosing-bugs/prove-it-works directly or optional worker; design only at ambiguity/boundary; no mandatory delegation, spec, ticket, playback, design, review, or user-only invocation.
- [x] Selection is model judgment from skill descriptions/schema; rendered/injected guidance and full Wave 2.1 mode matrix contain no deterministic regex/router/classifier/turn-mode authority and no forced-delegation/stale wording; turn classification advisory.
- [x] Defaults remain `mode: "warn"` and `adaptiveGuidance: false`, with `enforce`/`off`/direct bypasses, discovery budgets, worker ceilings, `security-reviewer`, quality gates, mandatory safety/verification/review intact; no `PERF-01` met claim without measurement; matrix labeled standalone, not integrated proof.

## Failure conditions
Any unmet criterion or exclusion above fails the ticket.

## Validation
```sh
node --test .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts
```
Manual fixture: run the four scenarios (typo, bounded bug, complex persisted format, high-risk security diff) and inspect rendered/injected guidance plus full rendered mode matrix. Confirm zero workers/specs for trivial work, optional delegation for bounded/complex work, mandatory `security-reviewer` for high-risk diff, no forced-delegation/stale wording or router/classifier, defaults/opt-in/bypasses/ceilings/security gates unchanged, and no `PERF-01` met claim; label matrix standalone, not integrated proof.

## Evidence

- **Implementation:** added concise advisory proportionality line in `.pi/extensions/orchestrator/delegation.ts` (`Comments/docs: direct.`, `Bounded bug: diagnosing-bugs/tdd/prove-it-works.`, `Persisted format: blast-radius/design; disjoint delegation optional.`, `Sensitive: security-reviewer required.`, `Reassess; simplify as risk falls.`) for warn/off, omitted under enforce; corrected the warn lead to `coder` for larger code edits only (no review/security implication); restored `/gate override <reason>` for disabled roles; shortened redundant advisory prose to keep `MAX_ADAPTIVE_DELEGATION_SECTION_CHARS = 2400`; added standalone R9 regression in `.pi/extensions/subagent/test/orchestrator-delegation.test.ts` and aligned guidance/docs (`AGENTS.md`, `instructions/AGENTS.md`, `docs/harness/workflow-schema.md`, skills).
- **Green:** `node --test .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts` → 222/222 pass, 0 fail; the prior wave5-05 delegation failure (`wave21 follow-up` huge-disabled section length) is resolved.
- **Contracts:** defaults remain `mode: "warn"` and `adaptiveGuidance: false`; enforce/off/direct bypasses, discovery budgets, ceilings, `security-reviewer`, and mandatory verification/review stay intact; matrix is standalone, not integrated proof, with no `PERF-01` met claim.
