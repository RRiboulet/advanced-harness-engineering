---
name: github
description: "Work with GitHub via gh CLI. Use when: handling issues, pull requests, CI runs, releases, or any gh command in this repo."
---

<!-- VENDORED, NOT OURS.
     github/SKILL.md — Copyright (c) mitsuhiko and contributors
     https://github.com/mitsuhiko/agent-stuff (skills/github/SKILL.md)
     Licensed under the Apache License, Version 2.0.
     Upstream: mitsupi v1.6.0, commit 0865c84.

     Four LOCAL ADAPTATIONS below, each marked in place:
       A. host-only gh auth; the general container receives no credentials
       B. the PR workflow (AGENTS.md prescribes --fill, --squash --delete-branch
          for a feature branch into dev, and a dev→main release merge that
          carries no --delete-branch at all)
       C. the token rule (never in .git/config, the Dockerfile, or a repo file)
       D. the --repo note (pointless inside this repo) -->

# GitHub Skill

Use the `gh` CLI to interact with GitHub. Always specify `--repo owner/repo` when not in a git directory, or use URLs directly.

<!-- LOCAL ADAPTATION D: --repo matters only outside a checkout. -->

## Authentication

<!-- LOCAL ADAPTATION A: authenticate gh on the host. The general
     devcontainer has no GH_TOKEN, GH_CONFIG_DIR, credential helper, or agent
     auth mount. devc does not source host env files; only explicit project
     localEnv mappings can consume values the caller explicitly exported. -->

## Pull Requests

<!-- LOCAL ADAPTATION B: the workflow is AGENTS.md's, not discretionary.
     Inside this repo: `git push -u origin <branch>`, then

         gh pr create --base dev --fill   # --base dev is required: this
                                          # repo's default branch is main, and
                                          # a bare `gh pr create` targets it

     Always say in the body what a reviewer should check and what you
     verified. Then, for a feature branch into dev:

         gh pr merge <n> --squash --delete-branch

     `--delete-branch` is not optional politeness: a squash merge does not put
     the branch tip in `dev`'s history, so a later `git branch -d` fails with
     "not fully merged" and needs `-D`. Letting gh delete both the local and
     the remote branch avoids both. After the merge, pull the target branch
     (`git checkout dev && git pull --ff-only`).

     A dev→main release merge is the one exception that is NOT a squash: use
     `gh pr merge <n> --merge` with NO `--delete-branch`. The head of that pull
     request is `dev`, the long-lived integration branch every feature branch
     is cut from, so the flag deletes it on the remote - and gh tries to delete
     the local branch too. This is the one merge whose head branch must
     survive; tag the merge commit on `main` and fast-forward `dev` to it
     (AGENTS.md "Releases", steps 4 and 5), and nothing needs re-creating.
     The squash-merge consequence for changelogs: a feature branch's commits
     no longer exist in `dev`, so release notes are written from PR titles and
     bodies, not from `git log`. -->

Check CI status on a PR:
```bash
gh pr checks 55 --repo owner/repo
```

List recent workflow runs:
```bash
gh run list --repo owner/repo --limit 10
```

View a run and see which steps failed:
```bash
gh run view <run-id> --repo owner/repo
```

View logs for failed steps only:
```bash
gh run view <run-id> --repo owner/repo --log-failed
```

## API for Advanced Queries

The `gh api` command is useful for accessing data not available through other subcommands.

Get PR with specific fields:
```bash
gh api repos/owner/repo/pulls/55 --jq '.title, .state, .user.login'
```

<!-- LOCAL ADAPTATION C: never put a token in `.git/config`, in the
     Dockerfile, or in a file in the repo. If authentication is needed
     mid-session, stop and ask rather than improvising — the repo has no CI
     to catch a committed secret. The repo's public docs make the same point
     (AGENTS.md "The workflow"; REVIEW_GUIDELINES.md). -->

## JSON Output

Most commands support `--json` for structured output.  You can use `--jq` to filter:

```bash
gh issue list --repo owner/repo --json number,title --jq '.[] | "\(.number): \(.title)"'
```