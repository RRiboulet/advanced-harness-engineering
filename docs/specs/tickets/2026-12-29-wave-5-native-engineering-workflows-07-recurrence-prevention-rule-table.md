---
id: "wave5-07"
status: done
blocked-by: []
---

# wave5-07: Recurrence prevention without unlocking user skills

**Parent:** [Wave 5 native engineering workflows specification](../2026-12-29-wave-5-native-engineering-workflows.md)
**Requirements:** W5-R7
**Blocked by:** None (wave5-01 done)
**Status:** done
**Conflict group:** Universal one writer per shared path across ALL wave5 tickets (wave5-01–10), including explicit overlaps 01 vs 09 and 06 vs 02/07; serialize shared doc/guidance/test edits, timed/bench runs, and final integration. Paths: `AGENTS.md` rule table, `.agent/quality.yaml` `rule-table`/`rule-table-tests`, `docs/harness/skills.md`, `docs/harness/workflow-schema.md`, `skills/diagnosing-bugs`, `skills/prove-it-works`, policy/rule-table tests; `NOTICE.md`/`licenses/` read-only

## Scope
For repeated mistake classes (twice) or recurring review/retro findings, add a correction-to-check loop at the highest durable layer first (architecture/boundary, type, lint, test, prose last); prefer enforced checks (W5-R7). Prove fail-with-mistake/pass-with-fix at a class seam, not one incident; if enforced, update the `AGENTS.md` owner row and run configured checker; stop at check/proof/row with no extra review/commit. Keep instructions minimal; subtract obsolete guidance only with evidence. Keep `prevent-recurrence` user-only/locked (`disable-model-invocation: true` via `discoverUserOnlySkills`, not in `DEFAULT_USER_ONLY_SKILLS`): suggest `/skill:prevent-recurrence` only; never read/auto-invoke/pin/unlock; configured rule-table checks stay runnable via quality gate. Consume wave5-01 prose corrections; leave locks/provenance unchanged.

## Exclusions
No longer instructions/another review instead of a durable check; no check that cannot bite or lacks fail-then-pass proof; no unlocking/pinning/auto-invoking `prevent-recurrence` or locked-path read; no unconfigured script bypass; no bloating `AGENTS.md`/skills or deleting protections without evidence; no lock/NOTICE/license change, scope/permission expansion, prevention claim without check/owner row, or extra review/commit step.

## Acceptance criteria
- [x] Repeated mistake class/recurring finding triggers highest durable check first; if enforced, `AGENTS.md` owner row + configured checker updated; stop at check/proof/row with no extra review/commit.
- [x] Seeded mistake makes class-level check fail and fix passes; cannot-bite/incident-only check rejected; obsolete guidance removed only with evidence; no unconfigured script bypass.
- [x] `prevent-recurrence` stays user-only/locked; guidance suggests `/skill:prevent-recurrence` only; locked request returns `workflow-denied` with no file access and no auto-invoke/pin/unlock; explicit user workflow follows its ladder.
- [x] Locks/`NOTICE.md`/`licenses/`/defaults unchanged; rule-table checks runnable via quality gate; stale `skills.md`/`workflow-schema.md` prose stays corrected; no scope/permission expansion or extra review/commit.

## Failure conditions
Any unmet criterion or exclusion above fails the ticket.

## Validation
```sh
node tools/quality-gate.mjs --check rule-table --no-cache --json
node tools/quality-gate.mjs --check rule-table-tests --no-cache --json
```
Manual repeated-mistake fixture: highest-layer check, seeded fail-then-pass at class seam, owner row when enforced, `/skill:prevent-recurrence` suggestion, and `workflow-denied` with no file read on a locked request. Confirm rule-table checks remain runnable via quality gate, locks/provenance unchanged, and no extra review/commit step required.

## Evidence

- **Recurrence fixture (class-level check):** seeded the R1 docs-drift class in `docs/harness/workflow-schema.md` (`>= 3` → `>= 2` files) and `docs/harness/skills.md` (`prevent-recurrence` called model-invoked). At revision `3afc6d9`, `node --test .pi/extensions/subagent/test/coding-skills.test.ts` failed 2/24 at the class seam (`docs lock and invocation prose matches real locks and counts`, `workflow-schema review thresholds match enforce-mode defaults`); restoring the corrected prose passed 24/24. This is the durable highest-layer test check, not an incident-only or prose reminder.
- **Owner row and guidance:** updated the existing `AGENTS.md` rule row to own naming/invocation/evidence/design/byte-cap/reference-link contracts (`node --test .pi/extensions/subagent/test/coding-skills.test.ts`) and added injected guidance in `AGENTS.md`/`instructions/AGENTS.md` and the `diagnosing-bugs`/`prove-it-works` skill bodies for the architecture/type/lint/test/prose ladder, fail-then-pass proof, `/skill:prevent-recurrence` suggestion only, and stop with no extra review/commit. `prevent-recurrence` remains frontmatter-locked via `discoverUserOnlySkills` and absent from `DEFAULT_USER_ONLY_SKILLS`; guidance never reads/auto-invokes it.
- **Locks and checks:** `node --test .pi/extensions/subagent/test/orchestrator-policy.test.ts` → 23 pass, 0 fail (includes R6/AC6 direct/nested locked reads returning structured `workflow-denied` with no file access and explicit user activation); `node tools/quality-gate.mjs --check rule-table --no-cache --json` → `ok: true`, `status: passed`; `node tools/quality-gate.mjs --check rule-table-tests --no-cache --json` → `ok: true`, 49/49 pass, 0 fail. `git diff -- NOTICE.md licenses package.json .agent/quality.yaml` empty; no lock, default, permission, scope, review, or commit change.
