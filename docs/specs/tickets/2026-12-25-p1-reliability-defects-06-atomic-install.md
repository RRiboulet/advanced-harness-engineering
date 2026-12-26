---
id: "p1rel-06"
status: done
blocked-by: []
---

# p1rel-06: Swap a skill or instruction file into place

**Parent:** [Close the confirmed P1 reliability defects](../2026-12-25-p1-reliability-defects.md)
**Requirements:** R6
**Blocked by:** None
**Status:** done

## What to build

`install_skill` must not remove the live target until the replacement is complete in a sibling temporary path. Copy mode stages with `cp -R`, writes the copy marker on the stage, then renames the live target aside, renames the stage into place, and removes the aside copy. Link mode creates the new symlink under a temporary name in the same directory, then renames it into place. If the swap fails, restore the previous target name and exit non-zero.

A re-run of an already-correct link still prints `unchanged`. `--copy` refresh still drops stale files inside the skill, but only after the swap. A foreign entry is still refused without `--force`, and `--force` still backs it up first.

`update_instructions` follows a symlink, writes a temp file in the real file's directory, preserves that file's permission bits, and renames over the real file. Do not `cat` onto the destination. Unbalanced or repeated markers still refuse before any replace. CRLF stays CRLF. `--dry-run` writes nothing, including under a failpoint.

`AGENT_SKILLS_FAILPOINT=before-swap` or `instructions-replace` stops after the stage exists and before the live path is replaced, then exits non-zero. Any other value is an error. Unset changes nothing. Do not document it in help text. An earlier skill that already swapped is not rolled back when a later one fails.

## Scope

- `scripts/install.sh`
- `scripts/test.sh` in its existing throwaway `HOME`

## Exclusions

No upstream `pi install` change. No user-facing flag. No whole-run rollback of a skill that already swapped. Do not close #19. Do not touch the real home directory.

## Acceptance criteria

- [ ] A `--copy` refresh whose `cp` fails leaves the previous `SKILL.md` bytes in place and exits non-zero.
- [ ] `AGENT_SKILLS_FAILPOINT=before-swap` on a link refresh leaves the existing symlink in place and exits non-zero.
- [ ] `AGENT_SKILLS_FAILPOINT=instructions-replace` leaves the previous instruction bytes and mode. `--instructions` on a symlink still updates the target file, not the symlink itself.
- [ ] A correct link re-run stays `unchanged`. Foreign-entry refusal, `--force` backup, unbalanced markers, and CRLF still pass. `--dry-run` does not create the stage.
- [ ] **Failure case:** on `d7efc42`, a failed `cp` after `rm -rf` leaves the skill path missing.

## Validation

Confirm the failed-copy case fails on `d7efc42` for that reason, then from the repository root:

```sh
bash scripts/test.sh
```
