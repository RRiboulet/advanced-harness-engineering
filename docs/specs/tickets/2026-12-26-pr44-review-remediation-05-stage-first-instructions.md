---
id: "pr44-05"
status: done
blocked-by: []
---

# pr44-05: Leave missing instructions absent until publication

**Parent:** [Remediate the five PR #44 review findings](../2026-12-26-pr44-review-remediation.md)
**Requirements:** R5
**Blocked by:** None
**Status:** done

## What to build

Render absent input as empty without creating a live placeholder. Stage beside the resolved destination, apply normal umask-based creation permissions, sync, then publish by rename. Preserve write-through for a symlink whose final referent is missing.

## Scope

- `scripts/install.sh`: missing-input and publication paths in `update_instructions`.
- `scripts/test.sh`: throwaway `HOME`, direct path and pre-existing symlink to an absent file in an existing directory.

## Exclusions

No new flags or dependencies, skill rollback or path traversal redesign (pr44-03). Creating a parent directory during real installation is allowed. Keep `AGENT_SKILLS_FAILPOINT` test-only.

## Acceptance criteria

- [ ] For each fixture scope `AGENT_SKILLS_FAILPOINT=instructions-replace` to one `--instructions` invocation. Expect non-zero exit, no new direct entry or referent, and the original symlink intact. Any failure before publication must leave the target absent.
- [ ] Retry without the failpoint under umask `022`. The intended file has mode `0644` and one complete block. Another install still leaves exactly one block.
- [ ] Missing-file uninstall succeeds without creating the file. Dry-run creates neither stage nor target. Existing-file failure keeps bytes and mode; CRLF and marker-validation tests still pass.

## Validation

Show on `29a4ca3` that the failpoint leaves an empty live file. After the fix run from the repository root:

```sh
bash scripts/test.sh
```
