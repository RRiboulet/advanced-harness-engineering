---
id: "retro-03"
status: done
blocked-by: []
---

# retro-03: Keep copy staging exclusive

**Parent:** [Prevent recurring Pi session failures](../2026-12-26-pi-session-retro.md)
**Requirements:** R3
**Blocked by:** None
**Status:** done

## Scope

Protect the copy stage in `scripts/install.sh` from creation through handoff to publication. Cover ownership loss in `scripts/test.sh`.

## Exclusions

Do not redesign link mode, publication or rollback.

## Acceptance criteria

- [x] Retain private staging ownership through copy and marker creation.
- [x] Do not release and reuse a temporary pathname or publish a substituted link.
- [x] Failure must not modify an outside destination or discard the live installation.

## Validation

1. Show the prior failure or a minimal broken fixture before accepting the guardrail.
2. Exercise the former release/recreate window with a controlled temporary fixture. Check external sentinel bytes and absence of external marker, previous install integrity on failure, and executable bits on success.
3. Remove the fault and record the passing result. Run `bash scripts/test.sh` in a disposable checkout with isolated home and destinations.

## Evidence

- Added an `scripts/test.sh` regression where a fake `awk` replaces the `.agent-skills-instructions.*` staging pathname with a symlink to an external file while instructions are rendered. The prior instruction path passed no stage identity to `swap_into_place` and wrote/chmodded through the replacement.
- Fixed `scripts/install.sh` instruction staging: the stage is pinned by identity, content and mode are written/chmodded/fsynced through a verified `O_NOFOLLOW` file descriptor, publication requires the same regular-file identity, and cleanup refuses an empty or mismatched identity. A substituted instruction stage is refused with the external file and live instruction file unchanged; copy and link staging ownership contracts remain covered by tests 70–75.
- Green focused: substitute instruction-stage regression plus the existing copy/link staging cases passed in the full disposable installer run (`bash scripts/test.sh`, 76 passed, 0 failed).
- Follow-up security review: private copy and instruction staging now receive creation identity from descriptors in `scripts/install-fs.py`, removing the initial pathname recapture window while retaining later descriptor and destination checks. Added deterministic substitution coverage; full disposable installer suite passes 80/80.
