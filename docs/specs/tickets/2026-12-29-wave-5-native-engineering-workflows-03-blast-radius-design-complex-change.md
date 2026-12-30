---
id: "wave5-03"
status: blocked
blocked-by: ["wave5-01"]
---

# wave5-03: Blast radius and design for complex change

**Parent:** [Wave 5 native engineering workflows specification](../2026-12-29-wave-5-native-engineering-workflows.md)
**Requirements:** W5-R3
**Blocked by:** [wave5-01](2026-12-29-wave-5-native-engineering-workflows-01-reuse-adapted-skills-locks-provenance.md)
**Status:** blocked
**Conflict group:** Universal one writer per shared path across ALL wave5 tickets (wave5-01–10), including explicit overlaps 01 vs 09 and 06 vs 02/07; serialize shared doc/guidance/test edits, timed/bench runs, and final integration. Paths: `skills/in-your-own-words`, `skills/blast-radius`, `skills/architect`, `docs/harness/workflow-schema.md`, `AGENTS.md`, `instructions/AGENTS.md`, injected guidance/tests

## Scope
Add lightweight blast-radius/design guidance (W5-R3) in skill bodies, `AGENTS.md`, and installed `instructions/AGENTS.md`; `workflow-schema.md` is reference only. Use `in-your-own-words` (goal/scope/done-when/assumptions), `blast-radius` (changed contracts, safe-because fact, search stops, `file:line` risks, evidence-ladder level), and `architect` before a boundary (two distinct shapes, one owner per mutable state, rejected-alt reason). Record output in existing records; escalate ambiguous/irreversible tradeoffs; bounded changes design only at a boundary; trivial changes skip.

## Exclusions
No design store/format/DB, scheduler, config, mandatory gate, or ceremony; no contract-boundary change without consumer/compat proof; no callers as proof, invented callers, level-less safe fact, missing rejected alt/state owner, or design artifact on trivial work.

## Acceptance criteria
- [ ] Ambiguous/multi-file/cross-boundary guidance requires the three skills and records two shapes, one owner per mutable state, chosen shape + rejected-alt reason, safe-because fact + evidence-ladder level, `file:line` risks, cleared search stops, likely files, validation commands.
- [ ] Contract/schema/persistence/wire/config/concurrency/migration work includes consumer/compat proof; callers alone, invented callers, or level-less safe fact rejected; ambiguous/irreversible tradeoffs escalate.
- [ ] Negative: typo/trivial fixture yields no design artifact/ceremony; bounded change designs only at a boundary; no new store/format/scheduler/config/gate.
- [ ] Guidance lives in injected/rendered sources, not only `workflow-schema.md`.

## Failure conditions
Any unmet criterion or exclusion above fails the ticket.

## Validation
```sh
node --test .pi/extensions/subagent/test/coding-skills.test.ts
```
Manual persisted-format/schema fixture records two shapes, one owner per mutable state, chosen shape, rejected alt, safe-because fact + proof/level, risks, cleared search stops, likely files, and validation commands; typo fixture yields no design artifact; inspect injected guidance and confirm no design DB/format/store/gate or scheduler/config was added.
