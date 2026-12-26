---
name: update-changelog
description: "Update CHANGELOG.md or CHANGELOG to match repo conventions."
disable-model-invocation: true
---

# Update Changelog

Update `CHANGELOG.md` (or `CHANGELOG` when `CHANGELOG.md` does not exist) to record user-relevant changes in the repository's own format.

## 1. Inspect the repository's conventions

Read the existing changelog file and any repository docs or tests that constrain it (`AGENTS.md`, `CONTRIBUTING.md`, or changelog structure tests). Treat the target repository as authoritative over any generic template:

- **Headings:** exact level and format for unreleased and released sections (e.g., `## Unreleased` vs. `## [Unreleased]`, `v` prefix, date format).
- **Subsections:** exact labels (e.g., `Added`, `Changed`, `Fixed`, plain-text labels like `Added:`, or flat bullets) and required label order.
- **Scope and tone:** level of detail, whether internal maintenance or refactoring is recorded, and whether PR/issue numbers (`#N`) are cited.
- **Retention:** whether older versions stay in the file indefinitely or older releases/majors are pruned at release time.

**Done when:** you can state the exact heading format, subsection order, entry tone, and retention rule used by the target repository.

## 2. Collect the changes in range

Determine the git range that matches the task:

- **Feature branch:** compare against the repository's base/integration branch (`git log <base>..HEAD` and `git diff <base>...HEAD`). If stacked on another unmerged branch, subtract that branch's commits (`git log <parent-branch>..HEAD`).
- **Release or integration branch:** find the latest tag (`git describe --tags --abbrev=0`) and inspect `git log <tag>..HEAD`.
- **Squash-merged PRs:** when `git log` shows one squashed commit per PR, inspect the merged PR titles and bodies (e.g., `gh pr list --state merged --search "merged:>=<date>" --json number,title,body` or `gh pr view <N>`) so user impact and context are not lost.

**Done when:** every commit or merged PR in range has been reviewed and filtered to the changes that belong in this changelog.

## 3. Write and place entries

- **Unreleased work:** append new entries to the existing Unreleased section. Add an Unreleased heading at the top (above the newest release) only if none exists. Leave unrelated historical release sections untouched.
- **Preparing a release:** retitle the Unreleased section to the new release heading (with today's date if the file includes dates), add a fresh empty Unreleased heading above it, apply any repository-defined pruning or retention rule in the same edit, and update `package.json` `"version"` (when present) to match the numbered release version (`X.Y.Z`).
- **Entry style:**
  - Start entries with past-tense verbs and lead with the user-visible effect.
  - Format code symbols, flags, and file paths in backticks (e.g., `--no-cache`, `parseConfig`).
  - Cite PR or issue numbers (`#N`) when available and matching repo style; omit raw commit hashes.
  - Order entries by impact (breaking changes, then features, then fixes/maintenance) within the file's subsection layout.

**Done when:** every selected change is recorded once in the right section, matching the surrounding entries in voice, granularity, and formatting.

## 4. Verify the result

1. Inspect `git diff` on the changelog to check heading levels, subsection order, markdown validity, and absence of duplicate or near-duplicate bullets.
2. Run any changelog or documentation checks defined by the repository.

**Done when:** `git diff` shows only the intended changelog update and all applicable repository checks pass.
