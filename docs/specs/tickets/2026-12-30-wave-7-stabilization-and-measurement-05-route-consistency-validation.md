---
id: "wave7-05"
status: blocked
blocked-by: ["wave7-02"]
---

# wave7-05: Validate ONB-02/ONB-04 route consistency after separate approval (W7-R4)

**Parent:** [Wave 7 stabilization and measurement specification](../2026-12-30-wave-7-stabilization-and-measurement.md)
**Requirements:** W7-R4 (ONB-02, ONB-04)
**Blocked by:** wave7-02
**Status:** blocked
**External conditions:** Separate recorded approval of the [wave2-13 install-route decision](2026-12-28-wave-2-adaptive-execution-13-install-route-decision-candidate.md) is pending and is not recorded; the candidate remains unapplied. The wave7-02 dependency is the recorded investigation handoff, not a route approval and not a fix claim.
**Conflict group:** `README.md`, `docs/harness/onboarding.md`, `docs/harness/pi-local-setup.md`, `scripts/bootstrap.sh` and the wave2-13 candidate fixture are one-owner-at-a-time; 05 validates after approval only, must not create a second decision/patch, and must not edit wave7-04/06 evidence or wave2-13.

## Scope
Only after separate recorded route approval, validate ONB-02/ONB-04 consistency: manually compare the README first five minutes, onboarding docs and `scripts/bootstrap.sh` bootstrap behavior for one recommended path, with intentional variants explicit and `/onboarding` reachable. Reuse and link the existing [wave2-13 decision](2026-12-28-wave-2-adaptive-execution-13-install-route-decision-candidate.md) and its [staged alignment patch](../fixtures/wave2-13-install-route-candidate/alignment.patch)/[README](../fixtures/wave2-13-install-route-candidate/README.md); this is not a second decision or patch. Until approval is recorded, keep the candidate unapplied and report blocked with no docs/bootstrap/route edits.

## Exclusions
No route approval invention, default/promotion, README/docs/bootstrap edits or candidate application before approval; not a second route decision or patch, and no competing patch or duplicate canonical path; no bootstrap behavior change contradicting tested commands or weakening conflict protection; no network install, real profile or secret; no marking ONB-02/ONB-04 done without approval and evidence; no dependency on host evidence or implementation work beyond the recorded handoff.

## Acceptance criteria
- [ ] Without separate route approval, the ticket remains blocked, the wave2-13 patch stays unapplied, active README/onboarding docs/`scripts/bootstrap.sh` remain unchanged, and no route decision is duplicated.
- [ ] Only after separate approval: README first five minutes, onboarding docs and bootstrap behavior agree on one recommended path; intentional variants are explicit; `/onboarding` entry is named consistently; no contradictory or duplicate canonical route remains.
- [ ] Documented commands match tested behavior; bootstrap conflict protection is preserved; validation uses an isolated temp HOME with no writes or secrets.
- [ ] Evidence links/reuses wave2-13 rather than creating a second decision/patch, and records approval reference, inspected files, commands/results and any remaining gap; no default/route promotion beyond the recorded approval.

## Failure conditions
Editing or applying route docs/bootstrap/patch without separate approval; creating a second decision or patch; contradictory/duplicate canonical routes or README leading with advanced setup; docs disagreeing with bootstrap or tested behavior; changing bootstrap conflict protection; claiming ONB-02/ONB-04 complete without approval/evidence; or leaking secrets/using real profiles.

## Validation
```sh
git apply --check docs/specs/fixtures/wave2-13-install-route-candidate/alignment.patch
bash scripts/bootstrap.sh --check --json
```
Manual after approval: inspect the recorded wave2-13 decision, README first five minutes, `docs/harness/onboarding.md`, `docs/harness/pi-local-setup.md` and `scripts/bootstrap.sh` in an isolated temporary HOME and agent dir for the one recommended path; verify explicit variants, `/onboarding` entry, no writes, no secrets and no promotion beyond approval. Before approval, perform only the read-only checks above and record blocked/unapplied without editing route files.

## Evidence
Pending. Initial parent-spec context at `71a6ce6`: wave2-13 candidate decision is recorded but pending approval; active README/bootstrap retain the local-checkout route while README also documents `git:` variants; the alignment patch remains staged/unapplied and ONB-02/ONB-04 remain Planned. Record any approval reference, read-only checks, isolated-HOME bootstrap result and limitations; absent approval, record blocked with the candidate still unapplied.
