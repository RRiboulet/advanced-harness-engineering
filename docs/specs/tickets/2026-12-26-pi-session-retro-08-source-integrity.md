---
id: "retro-08"
status: done
blocked-by: []
---

# retro-08: Detect installer test mutations of source skills

**Parent:** [Prevent recurring Pi session failures](../2026-12-26-pi-session-retro.md)
**Requirements:** R8
**Blocked by:** None
**Status:** done

## Scope

Isolate `scripts/test.sh` fixtures and compare source skill state on entry and exit, including failing paths.

## Exclusions

Do not assume the installer caused the historical overwrite or reset dirty files.

## Acceptance criteria

- [x] Isolate writable fixtures from source skills.
- [x] Compare pre/post source paths, bytes, modes and link targets, including on test failure.
- [x] Report drift and fail without restoring over user edits.
- [x] A pre-existing dirty tree alone is not a mutation.

## Validation

1. Show the prior failure or a minimal broken fixture before accepting the guardrail.
2. In a disposable checkout, start with a modified skill, run normally, then deliberately replace a fixture source with `kept` during a failing run. Confirm detection and non-destructive reporting. This does not assign blame for the historical overwrite.
3. Remove the fault and record the passing result. Run `bash scripts/test.sh` in a disposable checkout with isolated home and destinations.

## Evidence

- Added `fixture_prepare_file` to `scripts/test.sh`: writable fixture paths reject symlinked ancestor directories and materialize a symlinked final file as an independent regular file in the copied tree before any validator or installer-fixture write. Applied it to the repository-copy fixtures and every writable copied-skill destination in the suite.
- Added helper regression coverage: an absolute symlink fixture is materialized without changing the outside file bytes or mode, and a symlinked ancestor directory is refused without writes. Entry/exit source snapshots still detect byte, mode, link-target and path drift without restoring user edits, and now also record a regular-file symlink referent's mode, size and hash so overwriting through a source symlink cannot hide.
- Disposable checkout with a pre-existing absolute symlink at a source skill file and an external sentinel referent: `bash scripts/test.sh` passed all 76 tests and the external referent SHA-256 remained unchanged.
