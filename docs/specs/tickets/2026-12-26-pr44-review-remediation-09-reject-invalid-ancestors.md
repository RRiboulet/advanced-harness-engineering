---
id: "pr44-09"
status: done
blocked-by: []
---

# pr44-09: Reject invalid instruction ancestors before reporting a missing file

**Parent:** [Remediate PR #44 review findings](../2026-12-26-pr44-review-remediation.md)
**Requirements:** R9
**Blocked by:** None
**Status:** done

## What to build

Validate existing ancestors physically before `update_instructions` takes missing-file shortcuts. Distinguish genuinely missing components from loops, non-directory ancestors and traversal errors without creating probes. Invalid traversal must produce a diagnostic and non-zero status in every mode.

## Scope

- `scripts/install.sh`: instruction path resolution and the dry-run, uninstall and first-install branches.
- `scripts/test.sh`: use only the suite's throwaway `HOME` and exercise the real CLI.

## Exclusions

No new flags or dependencies, skill-swap changes or changes to successful missing-target behavior. Keep write-through for a valid link to an absent final referent.

## Acceptance criteria

- [x] Create `a -> b` and `b -> a` under the fixture home. Run `--instructions-only "$HOME/a/AGENTS.md"` with `--dry-run`, `--uninstall`, both together and neither. Each fails with a diagnostic.
- [x] Repeat with a regular file as the intermediate component. Check that failures preserve links and unrelated files and create no directory, stage or target. Reject traversal errors rather than reporting absence.
- [x] For a genuinely missing parent or leaf, dry-run and uninstall succeed without writes. Normal installation still creates the intended file. Existing final-component loop, symlink write-through and decoy tests pass.

## Validation

On `c5bdb9b`, demonstrate the false zero exit on an intermediate loop in dry-run and uninstall. No overwrite is needed to reproduce the defect. Then run from the repository root:

```sh
bash -n scripts/install.sh && bash -n scripts/test.sh && bash scripts/test.sh
```
