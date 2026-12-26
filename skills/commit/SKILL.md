---
name: commit
description: "Make a git commit following Conventional Commits format. Use when: committing current changes."
---

<!-- VENDORED, NOT OURS.
     commit/SKILL.md — Copyright (c) mitsuhiko and contributors
     https://github.com/mitsuhiko/agent-stuff (skills/commit/SKILL.md)
     Licensed under the Apache License, Version 2.0.
     Upstream: mitsupi v1.6.0, commit 0865c84.

     LOCAL ADAPTATION A below: the summary length rule. -->

Create a git commit for the current changes using a concise Conventional Commits-style subject.

## Format

`<type>(<scope>): <summary>`

- `type` REQUIRED. Use `feat` for new features, `fix` for bug fixes. Other common types: `docs`, `refactor`, `chore`, `test`, `perf`.
- `scope` OPTIONAL. Short noun in parentheses for the affected area (e.g., `api`, `parser`, `ui`).
- `summary` REQUIRED. Short, imperative, no trailing period.

<!-- LOCAL ADAPTATION A: the length rule. Upstream says "<= 72 chars", but 8
     subjects on `main` exceed that, the longest 102 — the convention
     here is a full sentence carrying the actual claim, with the detail in the
     body. Telling an agent to obey 72 would shorten subjects this repo has
     deliberately written long. (Counted on `main` at `d4fcca9`: 8 subjects over
     72 characters, the longest 102. Do not restate the total in prose anywhere —
     it goes stale with every commit; count it when you need it.) Upstream's "do NOT add sign-offs" IS correct here
     and is kept verbatim: zero Signed-off-by trailers in the whole history. -->

## Notes

- Body is OPTIONAL. If needed, add a blank line after the subject and write short paragraphs.
- Do NOT include breaking-change markers or footers.
- Do NOT add sign-offs (no `Signed-off-by`).
- Only commit; do NOT push.
- If it is unclear whether a file should be included, ask the user which files to commit.
- Treat any caller-provided arguments as additional commit guidance. Common patterns:
  - Freeform instructions should influence scope, summary, and body.
  - File paths or globs should limit which files to commit. If files are specified, only stage/commit those unless the user explicitly asks otherwise.
  - If arguments combine files and instructions, honor both.

## Before staging

1. **Check for an in-progress git operation:** a rebase, merge, cherry-pick, or bisect leaves `HEAD` detached, so creating a branch mid-operation strands it.

```bash
git status --porcelain=v2 --branch | head -1   # branch.head is "(detached)" mid-operation
ls .git/rebase-merge .git/rebase-apply 2>/dev/null   # rebase
git rev-parse -q --verify CHERRY_PICK_HEAD     # cherry-pick
git rev-parse -q --verify MERGE_HEAD           # merge
git rev-parse -q --verify REBASE_HEAD          # rebase (older git)
```

If any of those indicate work in progress, finish that operation (`--continue`, `--skip`, or `--abort`) before creating a branch or making a normal commit.
2. **Follow the repository's branch policy** (check `git branch --show-current` and any branch/base rules in the repo's `AGENTS.md`). If `HEAD` is detached (with no operation in progress) or on a protected branch, create a feature branch first.

## Steps

1. Infer from the prompt if the user provided specific file paths/globs and/or additional instructions.
2. Review `git status` and `git diff` to understand the current changes (limit to argument-specified files if provided).
3. (Optional) Run `git log -n 50 --pretty=format:%s` to see commonly used scopes.
4. If there are ambiguous extra files, ask the user for clarification before committing.
5. Stage only the intended files (all changes if no files specified).
6. Run `git commit -m "<subject>"` (and `-m "<body>"` if needed).
