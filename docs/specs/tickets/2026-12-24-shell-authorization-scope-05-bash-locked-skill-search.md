---
id: "shell-auth-05"
status: done
blocked-by: []
---

# shell-auth-05: Block bash searches of locked skills

**Parent:** [Close four shell authorization scope holes](../2026-12-24-shell-authorization-scope.md)
**Requirements:** R4
**Blocked by:** None
**Status:** done

## What to build

While a user-only skill is locked, bash blocks a reader whose search root is the `skills` directory or an ancestor of it. Readers are `grep`, `rg`, `ag`, `ack`, `find`, `fd`, `ls`, `cat`, `head`, and `tail`. A token of `skills`, `.`, or `..`, or an omitted path on one of those readers, is enough. Direct `skills/<locked>/...` stays blocked. `npm test` stays allowed.

## Scope

- `.pi/extensions/orchestrator/policy.ts` `detectLockedSkillAccess` bash branch, reusing the existing ancestor and skills-root helpers.
- `.pi/extensions/subagent/test/orchestrator-policy.test.ts`, plus one production host hook assertion if the detector test does not fire the tool hook.

## Exclusions

No interpreter detection. No git identity, credential-dump, or policy-file changes. Do not block every command whose cwd contains `skills/`. Do not treat the uncommitted working tree as the baseline or as done.

## Acceptance criteria

- [x] Bash `grep -r secret skills` and `rg secret .` hit a locked skill. Bash `cat skills/<locked>/SKILL.md` still hits. The grep tool on path `skills` still hits.
- [x] `npm test` does not hit.
- [x] **Non-goal:** a bash `python` or `node` command that names a locked skill file only inside a quoted string is not required to hit.

## Validation

From the repository root, confirm the two bash search cases return null on `HEAD`, then:

```sh
node --test --test-concurrency=2 --test-timeout=60000 \
  .pi/extensions/subagent/test/orchestrator-policy.test.ts
```
