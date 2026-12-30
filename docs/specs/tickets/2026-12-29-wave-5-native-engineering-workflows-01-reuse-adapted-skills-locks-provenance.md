---
id: "wave5-01"
status: done
blocked-by: []
---

# wave5-01: Reuse 14 adapted skills natively, locks/provenance intact

**Parent:** [Wave 5 native engineering workflows specification](../2026-12-29-wave-5-native-engineering-workflows.md)
**Requirements:** W5-R1
**Blocked by:** None (W5-S0 complete)
**Status:** done
**Conflict group:** Universal one writer per shared path across ALL wave5 tickets (wave5-01–10), including explicit overlaps 01 vs 09 and 06 vs 02/07; serialize shared doc/guidance/test edits, timed/bench runs, and final integration. Paths: `docs/harness/skills.md`, `docs/harness/workflow-schema.md`, generated `README.md` only if index changes, skill/policy docs tests (no lock/NOTICE edits)

## Scope
Reuse the 14 adapted pstack skills as-is and correct only stale lock/invocation prose (W5-R1). Keep 31 canonical skills (15 user-invoked/16 model-invoked; 9/5 adapted) with all 15 user-invoked and five adapted user-only locks intact. Fix `skills.md:10` and `workflow-schema.md` counts/thresholds (`3` files/`80` lines, `enforce`-only); schema stays descriptive/not auto-loaded. Preserve `NOTICE.md`, `licenses/`, `package.json`, frontmatters, and index; suggest `/skill:<name>` only for locked skills.

## Exclusions
No plugin/marketplace/remote fetch/duplicate/new skill, loader, grant, lock/NOTICE/license/provenance change, locked-path read/auto-invoke advice, stale prose authority, forced user invocation, or default/config/gate change.

## Acceptance criteria
- [x] 14 adapted skills reused by name; 31 canonical (15/16; 9/5 adapted); no plugin/remote/duplicate.
- [x] All 15 user-invoked and five adapted user-only locks intact via frontmatter, `discoverUserOnlySkills`, and `DEFAULT_USER_ONLY_SKILLS`; only explicit user workflow activates one.
- [x] `skills.md` and `workflow-schema.md` prose corrected per W5-R1; schema stays descriptive/not auto-loaded; stale prose not authority.
- [x] Locked request returns `workflow-denied` + `/skill:<name>` only with no file access; `git diff -- NOTICE.md licenses package.json` empty and no lock/default changed.

## Failure conditions
Any unmet criterion or exclusion above fails the ticket.

## Validation
```sh
node --test .pi/extensions/subagent/test/coding-skills.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts
node tools/skills-index.mjs --check
```
Manual: inspect adapted/31 canonical frontmatters, `skills.md`, `workflow-schema.md`, `NOTICE.md`, licenses, and index; request a locked skill and observe `workflow-denied` + `/skill:<name>` only with no file read; confirm `git diff -- NOTICE.md licenses package.json` is empty and no lock/default changed.

## Evidence

- **Red before doc fixes:** added focused regressions to `.pi/extensions/subagent/test/coding-skills.test.ts` for canonical 31/15/16 and adapted 14 (9/5) counts, stale `skills.md` lock/invocation prose, stale `workflow-schema.md` `>= 2` files / `>= 50` lines thresholds, missing `enforce`-only auto-gate wording, and locked skills listed as model-invoked. `node --test .pi/extensions/subagent/test/coding-skills.test.ts` failed those 3 doc-drift tests on current prose.
- **Fixed:** `docs/harness/skills.md` now marks `writing-for-agents` and `prevent-recurrence` user-invoked/user-only locked with `/skill:<name>` guidance and records 31 canonical (15/16; 14 adapted 9/5). `docs/harness/workflow-schema.md` now uses `>= 3` files / `>= 80` lines in opt-in `enforce` mode only, keeps the schema descriptive/not auto-loaded, routes all 15 locked skills via `/skill:<name>`, and lists the 16 model-invoked disciplines without locked entries.
- **Green:** `node --test .pi/extensions/subagent/test/coding-skills.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts` → 44 tests, 44 pass, 0 fail (includes existing `discoverUserOnlySkills`, `DEFAULT_USER_ONLY_SKILLS`, and locked-request `workflow-denied` coverage). `node tools/skills-index.mjs --check` → `README.md matches the 31 skills on disk`. `git diff -- NOTICE.md licenses package.json` → empty; `git diff --check` → clean. No lock, default, manifest, NOTICE, license, or skill frontmatter changed; no commit, full gate, or locked user-only file read was performed.
