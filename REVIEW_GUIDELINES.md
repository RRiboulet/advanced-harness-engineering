# Project Review Guidelines

These guidelines supplement the default review rubric. When in conflict,
project guidelines take precedence.

## One review per change

- **`prove-it-works` is not a review.** It is how the author proves a change and
  reports evidence. It never starts a reviewer.
- **Ad-hoc vs. delegation-gated reviews:**
  - An ad-hoc review runs **only when the user asks for one** (via `/review` or
    one requested `reviewer` / `security-reviewer` subagent).
  - In Pragmatic Orchestrator mode (`mode: "enforce"` or `"warn"`), non-doc
    edits reaching `>= 3` review-relevant files (`reviewThresholdFiles`) or
    `>= 80` changed lines (`reviewThresholdLines`) automatically arm a
    `code-review` gate before `git commit`, `git push`, `gh pr create`,
    `gh pr merge`, or settlement.
  - Same-context `orchestrator_record_review` is disallowed on parent-edited
    diffs once the review gate triggers while `reviewer` is enabled, and is
    otherwise permitted only for small, low-risk diffs: it is rejected when
    dirty files `> selfReviewMaxFiles` (`3`),
    changed lines `> selfReviewMaxLines` (`150`), any dirty file matches
    `selfReviewBlockedPatterns` (such as `**/auth/**`, `**/auth`, `**/auth.*`,
    `**/auth-*`, `**/auth-*/**`, `**/auth_*`, `**/auth_*/**`, `**/*-auth*`,
    `**/*-auth*/**`, `**/*_auth*`, `**/*_auth*/**`, `**/oauth*`,
    `**/oauth*/**`, `**/*security*`, `**/*security*/**`, `**/*crypto*`,
    `**/*crypto*/**`, `**/*policy*`, `**/*policy*/**`, `**/*credentials*`,
    `**/*credentials*/**`, `**/migrations/**`, `**/.github/workflows/**`), or
    the turn mode is `'security'`. Exceeding
    any of those thresholds requires an isolated `reviewer` or
    `security-reviewer` subagent (or an explicit `orchestrator_override`).
- **One review per change (structured fan-out allowed):**
  - Never run redundant sequential re-reviews for an unchanged diff, and never
    start a second reviewer because the first found little.
  - Inside `review-change` (Spec / Correctness / Standards axes) or
    `interrogate` (adversarial failure angles), **one structured parallel
    multi-axis or adversarial fan-out paired with a single deduplicating
    verifier** is permitted, provided it yields one consolidated review and
    spawned reviewers do not recursively spawn further reviewers.
- Do not repeat what the author already proved. Re-run a check only when you
  doubt it.

## What a review covers

Pin the change first. In this repository the base is `dev`, never `main`: a
branch or PR review is `git diff dev...HEAD`, and uncommitted work is
`git diff HEAD` plus untracked files. Confirm the ref resolves and the diff is
not empty.

Cover three axes and keep their findings apart — one kind must not mask another:

- **Spec.** Does the change do what was asked, and only that? Quote the
  requirement for anything missing, half-done, or implemented wrongly; call out
  behavior nobody asked for as scope creep. If no spec exists, judge against the
  request as stated and say so.
- **Correctness.** Try to break it: wrong results, unhandled edge cases (empty,
  null, boundary, duplicate, concurrent, retried), regressions, broken
  compatibility (public interfaces, persisted data, wire formats, config), error
  paths, and missing or weak tests:
  - Check shared test fixtures and stub modules whenever a diff adds or
    changes imports or exported symbols.
  - Flag mock-only tests when a fast (`<2s`) real-boundary test (in-process
    client/server, ephemeral or in-memory store, compiled query, or negative
    edge-case matrix) is feasible.

  **Every finding needs proof** — a failing test, a repro script, or command
  output. When a run is impractical, give the concrete failing path with
  `file:line`. Anything weaker is labelled "unverified" and kept separate.
- **Standards.** Documented conventions only: this file, `AGENTS.md`, and any
  `CONTRIBUTING.md`, ADR, or lint config. Skip what tooling already enforces.
  The smell baseline below is judgement calls, and a documented rule overrides
  them.

Report findings; fix them only when the user asked. Report in whatever format the review mechanism requires — `/review`
has its own priority tags, verdict, and human-reviewer callouts — but keep the
three axes distinguishable inside it.

## Standards baseline

Smells from Martin Fowler, *Refactoring*, chapter 3. Label them as possible
issues, never violations; if a documented repo rule endorses one, suppress it.

- **Mysterious Name** — the name hides what it does; rename, or the design is murky.
- **Duplicated Code** — same logic shape in several places; extract the shared shape.
- **Feature Envy** — a function reaches into another object's data; move it next to the data.
- **Data Clumps** — the same few fields travel together; bundle them into one type.
- **Primitive Obsession** — a primitive stands in for a domain concept; give it a type.
- **Repeated Switches** — the same switch on the same type in several places; one shared map or polymorphism.
- **Shotgun Surgery** — one logical change forces scattered edits; gather what changes together.
- **Divergent Change** — one module edited for unrelated reasons; split it.
- **Speculative Generality** — abstractions for needs the spec does not have; delete them.
- **Message Chains** — long navigation a caller should not depend on; hide the walk.
- **Middle Man** — a class that mostly delegates; cut it and call the real target.
- **Refused Bequest** — a subclass ignoring most of what it inherits; use composition.

Also flag subtraction the change could have made (dead code, stale flags,
redundant validation, a bigger diff than the problem needs), comments that
narrate the next line or the change history instead of explaining why, and prose
that is vague or hyped without evidence.

Treat comments that rationalize avoidable workarounds or escape hatches in code
we control (timing, race, retry, or legacy excuses) as defects requiring a
root-cause fix or deterministic constraint (a type, lint rule, test, or
structural boundary); allow unavoidable external/upstream workarounds only when
they cite an upstream issue/reference and removal condition.

## Branch hygiene

- **Always check your base before committing.** A branch must be based on
  `dev`, never on `main` or on another feature branch. Verify with:
  ```bash
  git fetch origin
  git merge-base --is-ancestor dev HEAD    # must succeed
  git log --oneline dev..HEAD              # must list ONLY this change's commits
  ```
- `node tools/branch-base.mjs` runs both checks plus the stacked-branch case
  against a freshly fetched `origin/dev` and is what CI runs; a nonzero exit is
  the same red build, so do not override it with the hand commands.
- A branch legitimately based on another unmerged feature branch still shows
  foreign commits in `git log dev..HEAD`. Subtract the base explicitly
  (`git log dev..feature-a`) or rebase onto `dev` first.

## Tokens and secrets

- Never put a token in `.git/config`, in a Dockerfile, or in a file tracked
  in the repo. If authentication is needed mid-session, stop and ask rather
  than improvising.
- GitHub and Pi authentication stay on the host. The general devcontainer has
  no token env, credential helper, agent auth store, or credential volume.

## Changelog

- `CHANGELOG.md`'s `Unreleased` section is shared ground. Two changes in
  flight both adding a `Maintenance` bullet will conflict on merge even when
  their code does not.
- The `Unreleased` section must be retitled to the current version at release
  time, and a fresh empty `## Unreleased` must be added above it.
- Nothing else in `CHANGELOG.md` moves during a release.

## PR workflow

- After a squash merge the branch's individual commits no longer exist in
  `main`, so release notes are written from PR titles and bodies, not from
  `git log`.
- PR bodies must state what a reviewer should check and what was verified.
- Never build on `main`; everything is built on `dev`.

## Line endings

- `.gitattributes` sets `* text=auto eol=lf`. A file whose blob is LF may
  still be CRLF in the working tree if it was checked out before the attribute
  existed. It shows as clean in `git status` yet bash fails on it.
- If a shell script fails inexplicably, check it before trusting `git status`:
  ```bash
  grep -qU $'\r' <file> && echo "CRLF in working tree"
  ```
- Repair the whole tree with:
  ```bash
  git add --renormalize .
  git ls-files -z | xargs -0 rm -f && git checkout-index -a -f
  ```
