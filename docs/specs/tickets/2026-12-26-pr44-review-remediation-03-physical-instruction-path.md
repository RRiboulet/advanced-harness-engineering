---
id: "pr44-03"
status: done
blocked-by: []
---

# pr44-03: Replace only the physical instruction target

**Parent:** [Remediate the five PR #44 review findings](../2026-12-26-pr44-review-remediation.md)
**Requirements:** R3
**Blocked by:** None
**Status:** done

## What to build

Resolve relative symlink contents from the containing directory and traverse directory components, including `..`, physically. Use the same destination for reading, mode lookup, sibling staging and replacement, even when only the final file is missing. Preserve the symlink chain.

## Scope

- `scripts/install.sh`: `resolve_real_file` and path handling in `update_instructions`.
- `scripts/test.sh`: create all path fixtures under the throwaway `HOME`.

## Exclusions

No new installer dependencies or flags, protection against concurrent external path swaps, or skill swap changes. Failed first publication belongs to pr44-05.

## Acceptance criteria

- [ ] Create `a/link -> ../b/subdir` and `a/instructions -> link/../AGENTS.md` with `b/subdir` present. Give `a/AGENTS.md` and `b/AGENTS.md` distinct bytes and modes.
- [ ] Install through `a/instructions`. Only `b/AGENTS.md` gains the block; its original text and mode survive. Both symlinks and the decoy's bytes and mode remain unchanged.
- [ ] Reinstall without duplicating the block, then uninstall through the link. Only the intended block is removed. With the final referent absent, a successful install creates it under `b`, not `a`.
- [ ] An unresolvable or looping chain exits non-zero without replacing any file.

## Validation

Show on `29a4ca3` that logical parent traversal directs the rename to the decoy. After the fix run from the repository root:

```sh
bash scripts/test.sh
```
