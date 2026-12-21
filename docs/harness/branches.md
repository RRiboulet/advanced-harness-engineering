# Branch Discipline and Base Verification

## Why check the base before committing

Branching off the wrong parent happened three times in one session, each time shipping a pull request carrying another branch's commits — caught by a reviewer rather than the author. Both manual checks below are needed because the two failure modes look different:

```bash
git fetch origin
git merge-base --is-ancestor dev HEAD    # 0 = base is right, 1 = it is not
git log --oneline dev..HEAD              # should list ONLY this change's commits
```

The ancestor check catches branching off `main` or off a stale `dev`. In that case `git log dev..HEAD` prints nothing — `HEAD` has nothing `dev` lacks — so a log-only check reports a clean branch that is quietly based on the wrong commit. Once the ancestor check fails, the log shows what is in the way.

| Situation | `git log dev..HEAD` | `merge-base --is-ancestor` |
|---|---|---|
| Branched off `main` (behind `dev`) | empty — misses it | fails — catches it |
| Foreign commits stacked on `dev` | lists them | passes — base is right |
| Correct branch off `dev` | only this change's commits | passes |

`git fetch` first is essential: comparing against an outdated local `dev` flags already-merged PRs as foreign commits, causing false alarms.

`node tools/branch-base.mjs` runs both checks plus the stacked-branch case against freshly fetched `origin/dev` and prints one line naming the classification (`correct`, `superseded`, `behind-dev`, `foreign-commits`, `wrong-base`) and the fix.

A branch legitimately stacked on an unmerged feature branch shows foreign commits; subtract the base branch explicitly (`git log dev..feature-a`) or rebase onto `dev` first.

## Feature workflow

1. Work on a feature branch off `dev`; commit per `skills/commit/`.
2. `git push -u origin <branch>`
3. `gh pr create --base dev --fill` — `--base dev` is required because the default branch is `main`; inspect the generated title and summarize verification in the body.
4. `gh pr merge --squash --delete-branch` — squash tips are not in `dev` history, so let `gh` delete both local and remote branches.
5. `git checkout dev && git pull --ff-only`

## Release workflow (`dev` → `main`; tags cut from `main` only)

1. On `dev`, update `CHANGELOG.md` (`## Unreleased` → `## vX.Y.Z — <today>`, fresh `## Unreleased` above; per `/skill:update-changelog`, checked by `.pi/extensions/subagent/test/changelog-structure.test.ts`), bump `package.json` `"version"` to match, and verify parity with `node tools/check-release-sync.mjs`. A release that starts a new major also deletes the older major's sections in that same commit: the file holds `## Unreleased` and the newest major only, and every older release stays reachable through its tag (`git show vX.Y.Z:CHANGELOG.md`).
2. Commit, push `dev`, and open PR `dev` → `main`. Never squash a release.
3. `gh pr merge <n> --merge` — do not pass `--delete-branch` because `dev` is the head branch and must survive.
4. Tag the merge commit on `main` and push: `git tag -a vX.Y.Z -m "vX.Y.Z" && git push origin vX.Y.Z`.
5. Fast-forward `dev` to `main` so `git describe --tags` sees the new tag: `git checkout dev && git merge --ff-only main && git push origin dev`.
6. After tagging or updating your local Pi install, verify that `~/.pi/agent/settings.json` and the installed git clone are not lagging behind `origin/dev` or pinned to a missing tag: `node tools/check-release-sync.mjs --check-installed`.

Versions are git tags. The `pi` manifest in `package.json` makes this repo installable as `pi install git:github.com/RRiboulet/advanced-harness-engineering`. When working from a checkout, use `pi install /path/to/advanced-harness-engineering` so the manifest-declared top-level `skills/` are loaded. Project discovery alone normally covers only `.pi/skills/` and `.agents/skills/`; this checkout also explicitly sets `"skills": ["../skills"]` in `.pi/settings.json`.

## Why a branch per change

`CHANGELOG.md`'s `Unreleased` section is shared ground: two in-flight changes that both add a `Maintenance` bullet conflict on merge even when their code does not. Keeping one branch per change isolates its tests, files, and changelog entry and makes each branch independently verifiable in a worktree. When multiple branches are ready at once, merge or rebase in any order — `dev` is not a priority queue.
