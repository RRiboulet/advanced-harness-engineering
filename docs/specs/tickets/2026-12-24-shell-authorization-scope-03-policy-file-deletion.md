---
id: "shell-auth-03"
status: ready
blocked-by: []
---

# shell-auth-03: Block shell deletion of a policy file

**Parent:** [Close four shell authorization scope holes](../2026-12-24-shell-authorization-scope.md)
**Requirements:** R3
**Blocked by:** None
**Status:** ready

## What to build

Block bash that deletes a protected policy file by a literal path, a glob that can match that file's basename in its directory, `find` with `-name` or `-iname` matching that basename plus `-delete` or `-exec`/`-execdir` of `rm`, or removal of the directory that contains the file. Classification stays static.

## Scope

- `.pi/extensions/orchestrator/policy.ts` `findPolicyMutationInCommand`.
- Existing policy-mutation host cases, in `.pi/extensions/subagent/test/uce-04-permissions-and-scoped-grants.test.ts` or the UCE-03 production policy-hook test, whichever already fires those bash mutations.

## Exclusions

Loader disappearance and restoration belong to `shell-auth-04`. No git identity, credential-dump, or locked-skill changes. Do not execute the suspect command to decide. Do not parse every `find` action. Do not treat the uncommitted working tree as the baseline or as done.

## Acceptance criteria

- [ ] `rm .pi/perm*.json`, `find .pi -name permissions.json -delete`, `rm .pi`, and `rm -rf .pi` are blocked as policy-file mutation when that directory holds a protected policy file.
- [ ] Literal `rm .pi/permissions.json` and `cd .pi && rm permissions.json` stay blocked.
- [ ] **Failure case:** a glob or `find -delete` that does not name the policy basename, and a `find` that deletes the file without `-delete` or `-exec rm`, is not required to block.

## Validation

From the repository root, confirm the glob and `find -delete` cases are allowed on `HEAD`, then run the test file you extended:

```sh
node --test --test-concurrency=2 --test-timeout=60000 \
  .pi/extensions/subagent/test/uce-04-permissions-and-scoped-grants.test.ts \
  .pi/extensions/subagent/test/uce-03-policy-precedence.test.ts
```
