---
id: "wave2-17"
status: blocked
blocked-by: ["wave2-16"]
---

# wave2-17: Record explicit approval before promoting any Wave 2 default

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R10
**Blocked by:** wave2-16; explicit default-promotion approval required
**Status:** blocked
**Conflict group:** shared defaults/README/roadmap/changelog (serialize with wave2-13/15, last)

## Scope
Record explicit approval before promoting any Wave 2 default (adaptive guidance, context defaults, skill/preference behavior, install route). Requires wave2-16's recorded authorized R3 evidence plus explicit approval naming each promoted default and approver; without either, keep candidates opt-in/disabled, record blocked, and do not promote or invent approval. Update evidence, roadmap, changelog, and rollback references truthfully with one integrated HEAD and Wave 1 P0s closed.

## Exclusions
No promotion or invented approval without both authorized evidence and explicit approval; no unapproved default changes; no proposed threshold promoted to a commitment; no weakened safety/verification/gates; no reopening Wave 1 P0; no live spend beyond authorized wave2-16; no implementation if not approved.

## Acceptance criteria
- [ ] Explicit approval and authorized R3 evidence are recorded before any default change; each promoted default names approver/date/evidence and a verified rollback reference.
- [ ] Without either prerequisite, defaults remain candidate/opt-in and status stays blocked; `BENCH-01`/roadmap status remain truthful and Wave 1 P0s stay closed.

## Failure conditions
- Promoting or inventing approval without both prerequisites, changing defaults early, hiding limitations/missing cells, treating a proposed threshold as a commitment, or reopening P0/safety.

## Validation
```sh
git diff
node tools/branch-base.mjs
```
Manual: review wave2-16 authorized evidence, recorded approval, default config diffs, rollback notes/tests, roadmap/changelog accuracy, and `git status --short`; only on an approved promotion HEAD run `node tools/quality-gate.mjs --stage final_gate --no-cache` and record revision/host load/results. If blocked, do not run live tasks or change defaults.

## Evidence
_Blocked — no explicit default-promotion approval or authorized R3 evidence is recorded; defaults remain candidate/opt-in and no default changes were made._
