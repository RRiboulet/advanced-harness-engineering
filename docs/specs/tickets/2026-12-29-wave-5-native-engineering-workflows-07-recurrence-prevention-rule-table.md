---
id: "wave5-07"
status: blocked
blocked-by: ["wave5-01"]
---

# wave5-07: Recurrence prevention without unlocking user skills

**Parent:** [Wave 5 native engineering workflows specification](../2026-12-29-wave-5-native-engineering-workflows.md)
**Requirements:** W5-R7
**Blocked by:** [wave5-01](2026-12-29-wave-5-native-engineering-workflows-01-reuse-adapted-skills-locks-provenance.md)
**Status:** blocked
**Conflict group:** Universal one writer per shared path across ALL wave5 tickets (wave5-01–10), including explicit overlaps 01 vs 09 and 06 vs 02/07; serialize shared doc/guidance/test edits, timed/bench runs, and final integration. Paths: `AGENTS.md` rule table, `.agent/quality.yaml` `rule-table`/`rule-table-tests`, `docs/harness/skills.md`, `docs/harness/workflow-schema.md`, `skills/diagnosing-bugs`, `skills/prove-it-works`, policy/rule-table tests; `NOTICE.md`/`licenses/` read-only

## Scope
For repeated mistake classes (twice) or recurring review/retro findings, add a correction-to-check loop at the highest durable layer first (architecture/boundary, type, lint, test, prose last); prefer enforced checks (W5-R7). Prove fail-with-mistake/pass-with-fix at a class seam, not one incident; if enforced, update the `AGENTS.md` owner row and run configured checker; stop at check/proof/row with no extra review/commit. Keep instructions minimal; subtract obsolete guidance only with evidence. Keep `prevent-recurrence` user-only/locked (`disable-model-invocation: true` via `discoverUserOnlySkills`, not in `DEFAULT_USER_ONLY_SKILLS`): suggest `/skill:prevent-recurrence` only; never read/auto-invoke/pin/unlock; configured rule-table checks stay runnable via quality gate. Consume wave5-01 prose corrections; leave locks/provenance unchanged.

## Exclusions
No longer instructions/another review instead of a durable check; no check that cannot bite or lacks fail-then-pass proof; no unlocking/pinning/auto-invoking `prevent-recurrence` or locked-path read; no unconfigured script bypass; no bloating `AGENTS.md`/skills or deleting protections without evidence; no lock/NOTICE/license change, scope/permission expansion, prevention claim without check/owner row, or extra review/commit step.

## Acceptance criteria
- [ ] Repeated mistake class/recurring finding triggers highest durable check first; if enforced, `AGENTS.md` owner row + configured checker updated; stop at check/proof/row with no extra review/commit.
- [ ] Seeded mistake makes class-level check fail and fix passes; cannot-bite/incident-only check rejected; obsolete guidance removed only with evidence; no unconfigured script bypass.
- [ ] `prevent-recurrence` stays user-only/locked; guidance suggests `/skill:prevent-recurrence` only; locked request returns `workflow-denied` with no file access and no auto-invoke/pin/unlock; explicit user workflow follows its ladder.
- [ ] Locks/`NOTICE.md`/`licenses/`/defaults unchanged; rule-table checks runnable via quality gate; stale `skills.md`/`workflow-schema.md` prose stays corrected; no scope/permission expansion or extra review/commit.

## Failure conditions
Any unmet criterion or exclusion above fails the ticket.

## Validation
```sh
node tools/quality-gate.mjs --check rule-table --no-cache --json
node tools/quality-gate.mjs --check rule-table-tests --no-cache --json
```
Manual repeated-mistake fixture: highest-layer check, seeded fail-then-pass at class seam, owner row when enforced, `/skill:prevent-recurrence` suggestion, and `workflow-denied` with no file read on a locked request. Confirm rule-table checks remain runnable via quality gate, locks/provenance unchanged, and no extra review/commit step required.
