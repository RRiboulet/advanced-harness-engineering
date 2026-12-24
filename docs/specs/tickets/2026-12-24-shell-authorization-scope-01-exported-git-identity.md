---
id: "shell-auth-01"
status: ready
blocked-by: []
---

# shell-auth-01: Scope exported GIT_DIR and GIT_WORK_TREE

**Parent:** [Close four shell authorization scope holes](../2026-12-24-shell-authorization-scope.md)
**Requirements:** R1
**Blocked by:** None
**Status:** ready

## What to build

A `git` segment must use `GIT_DIR` and `GIT_WORK_TREE` from inline environment plus `export` / `unset` state carried in the same command. If either variable is set and the target repository cannot be resolved, block the bash call. Do not authorize it as the current checkout's git capability.

## Scope

- `.pi/extensions/orchestrator/policy.ts` `analyzeShellCommand` carried environment for git.
- `.pi/extensions/orchestrator/policy-files.ts` `resolveRepoPolicyContext` when a git dir or work tree was requested and `rev-parse` fails.
- `.pi/extensions/subagent/test/uce-04-permissions-and-scoped-grants.test.ts`

## Exclusions

No credential-dump classification, policy-file deletion guard, loader disappearance state, or locked-skill bash changes. Do not push to a remote. Do not treat the uncommitted working tree as the baseline or as done.

## Acceptance criteria

- [ ] With a session grant in repo A and a `git:push` deny in repo B, `export GIT_DIR=<B>/.git; git push origin main` and the `&&` form are blocked by B's deny and do not prompt again.
- [ ] Inline `GIT_DIR=` and `git -C <B>` stay blocked by that deny.
- [ ] **Failure case:** `export GIT_DIR=/tmp/does-not-exist; git push origin main` is blocked and does not reuse A's grant. The same for a set but unresolvable `GIT_WORK_TREE`.

## Validation

From the repository root, confirm the new cases fail on `HEAD` for the reasons in the spec, then:

```sh
node --test --test-concurrency=2 --test-timeout=60000 \
  .pi/extensions/subagent/test/uce-04-permissions-and-scoped-grants.test.ts
```
