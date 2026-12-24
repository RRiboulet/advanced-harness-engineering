---
id: "shell-auth-02"
status: ready
blocked-by: []
---

# shell-auth-02: Classify env, export -p, set, and compgen -e

**Parent:** [Close four shell authorization scope holes](../2026-12-24-shell-authorization-scope.md)
**Requirements:** R2
**Blocked by:** None
**Status:** ready

## What to build

Bare `env`, `export -p`, bare `set`, and `compgen -e` require the same `credential-store:environment` approval as bare `printenv`. Ordinary assignments and option-only `set` stay ordinary. Interpreter one-liners stay unclassified.

## Scope

- `.pi/extensions/orchestrator/policy.ts` `detectShellCredentialAccess` and the wrapper strip that currently drops bare `env`.
- `.pi/extensions/subagent/test/uce-02-sensitive-classification.test.ts`

## Exclusions

No git identity scoping, policy-file guard, or locked-skill changes. Do not classify `python` or `node` one-liners. Do not build a shell sandbox. Do not treat the uncommitted working tree as the baseline or as done.

## Acceptance criteria

- [ ] `env`, `export -p`, `set`, and `compgen -e` are blocked as `credential-store:environment`. Bare `printenv` still is.
- [ ] `env FOO=1 git status`, `export FOO=bar`, and `set -e` are not credential dumps.
- [ ] **Non-goal:** `python3 -c 'print(open(".env").read())'` and `node -e 'console.log(process.env.GH_TOKEN)'` are not classified as credential-store access.

## Validation

From the repository root, confirm the new dump cases fail on `HEAD`, then:

```sh
node --test --test-concurrency=2 --test-timeout=60000 \
  .pi/extensions/subagent/test/uce-02-sensitive-classification.test.ts
```
