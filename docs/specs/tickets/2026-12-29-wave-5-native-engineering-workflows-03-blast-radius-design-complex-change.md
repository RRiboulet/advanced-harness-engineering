---
id: "wave5-03"
status: done
blocked-by: []
---

# wave5-03: Blast radius and design for complex change

**Parent:** [Wave 5 native engineering workflows specification](../2026-12-29-wave-5-native-engineering-workflows.md)
**Requirements:** W5-R3
**Blocked by:** None (wave5-01 done)
**Status:** done
**Conflict group:** Universal one writer per shared path across ALL wave5 tickets (wave5-01–10), including explicit overlaps 01 vs 09 and 06 vs 02/07; serialize shared doc/guidance/test edits, timed/bench runs, and final integration. Paths: `skills/in-your-own-words`, `skills/blast-radius`, `skills/architect`, `docs/harness/workflow-schema.md`, `AGENTS.md`, `instructions/AGENTS.md`, injected guidance/tests

## Scope
Add lightweight blast-radius/design guidance (W5-R3) in skill bodies, `AGENTS.md`, and installed `instructions/AGENTS.md`; `workflow-schema.md` is reference only. Use `in-your-own-words` (goal/scope/done-when/assumptions), `blast-radius` (changed contracts, safe-because fact, search stops, `file:line` risks, evidence-ladder level), and `architect` before a boundary (two distinct shapes, one owner per mutable state, rejected-alt reason). Record output in existing records; escalate ambiguous/irreversible tradeoffs; bounded changes design only at a boundary; trivial changes skip.

## Exclusions
No design store/format/DB, scheduler, config, mandatory gate, or ceremony; no contract-boundary change without consumer/compat proof; no callers as proof, invented callers, level-less safe fact, missing rejected alt/state owner, or design artifact on trivial work.

## Acceptance criteria
- [x] Ambiguous/multi-file/cross-boundary guidance requires the three skills and records two shapes, one owner per mutable state, chosen shape + rejected-alt reason, safe-because fact + evidence-ladder level, `file:line` risks, cleared search stops, likely files, validation commands.
- [x] Contract/schema/persistence/wire/config/concurrency/migration work includes consumer/compat proof; callers alone, invented callers, or level-less safe fact rejected; ambiguous/irreversible tradeoffs escalate.
- [x] Negative: typo/trivial fixture yields no design artifact/ceremony; bounded change designs only at a boundary; no new store/format/scheduler/config/gate.
- [x] Guidance lives in injected/rendered sources, not only `workflow-schema.md`.

## Failure conditions
Any unmet criterion or exclusion above fails the ticket.

## Validation
```sh
node --test .pi/extensions/subagent/test/coding-skills.test.ts
```
Manual persisted-format/schema fixture records two shapes, one owner per mutable state, chosen shape, rejected alt, safe-because fact + proof/level, risks, cleared search stops, likely files, and validation commands; typo fixture yields no design artifact; inspect injected guidance and confirm no design DB/format/store/gate or scheduler/config was added.

## Evidence

- **Red before guidance:** added class-level design guidance regressions to `.pi/extensions/subagent/test/coding-skills.test.ts`; `design guidance` failed before edits on missing trivial-skip/existing-record/no-design-store wording and missing contract consumer/compat proof in skill and injected guidance.
- **Fixed:** updated `skills/in-your-own-words`, `skills/blast-radius`, and `skills/architect` (goal/scope/done-when/assumptions playback in existing records, changed contracts, safe-because fact + evidence-ladder level, search stops, `file:line` risks, cleared checks, likely files, validation commands, two distinct shapes, one mutable-state owner, rejected-alt reason, consumer/compat proof not callers alone, escalation, trivial/bounded skip) plus `AGENTS.md` and `instructions/AGENTS.md`; `workflow-schema.md` recipe C/reference note updated descriptively only.
- **Manual design fixture:** `.artifacts/wave5-03-design/design.md` recorded Shape A vs Shape B, one owner per mutable state, chosen shape + rejected-alt reason, safe-because fact at evidence-ladder level **Ran** (`compat-check.mjs` → `compat ok: legacy record loads and saves as v1`), `file:line` risks, cleared search stops, likely files, and validation commands; `node --test .artifacts/wave5-03-design/filter-store.test.mjs` → 2 pass, 0 fail. `.artifacts/wave5-03-typo/` typo diff check produced no `design.md` or design artifact.
- **Green:** `node --test .pi/extensions/subagent/test/coding-skills.test.ts` → 24 pass, 0 fail; `python3 scripts/validate.py` → ok; `git diff --check` clean. No new design store/format/DB/scheduler/config/gate or CLI/authority change.
