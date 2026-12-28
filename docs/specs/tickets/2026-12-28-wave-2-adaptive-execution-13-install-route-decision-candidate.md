---
id: "wave2-13"
status: ready
blocked-by: []
---

# wave2-13: Decide the canonical install route before docs changes, candidate only

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R9
**Blocked by:** None
**Status:** ready
**Conflict group:** shared README/onboarding/pi-local-setup/bootstrap docs (serialize with wave2-11/12/15; decision first)

## Scope
Record a candidate canonical install-route decision for `ONB-02`/`ONB-04` before editing docs: one clearly recommended install command and first-five-minutes flow, project-local/checkout paths documented as intentional variants, a `/onboarding` route, and resolution of README-versus-`scripts/bootstrap.sh`/onboarding checkout contradictions. After recording the decision, align `README.md`, `docs/harness/onboarding.md`, `docs/harness/pi-local-setup.md`, and `scripts/bootstrap.sh` to it as a candidate; do not promote a default route or add a competing path.

## Exclusions
No README/docs/bootstrap edits before the decision is recorded; no default promotion; no contradictory package-vs-checkout instructions; no advanced setup leading README; no duplicate canonical path; no bootstrap behavior change that contradicts tested commands; no new privileges or secrets.

## Acceptance criteria
- [ ] Candidate decision is recorded before any docs edit, naming the one recommended route, intentional variants, `/onboarding` entry, and owned files.
- [ ] README leads with first five minutes and one recommended command; variants are explicit; docs and `scripts/bootstrap.sh` agree and documented commands match tested behavior; no default route promotion.

## Failure conditions
- Docs changed before the decision, contradictory/duplicate canonical routes, README leading with advanced setup, docs disagreeing with bootstrap or tested behavior, default promotion, or secret leakage.

## Validation
```sh
bash scripts/bootstrap.sh --check --json
```
Manual: inspect the decision record, README, `docs/harness/onboarding.md`, `docs/harness/pi-local-setup.md`, and `scripts/bootstrap.sh` in an isolated temporary HOME for one canonical route, no writes, and no secrets; verify no promotion.

## Evidence
_Pending — record revision, decision, commands, docs inspection, and limitations._
