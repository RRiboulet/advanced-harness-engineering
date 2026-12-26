# Close four shell authorization scope holes

## Objective

A bash command must be judged against the repository, credential store, policy file, and locked skill it actually reaches. The four holes below let an ordinary shell command reuse the wrong repo grant, print the environment, delete a deny file, or read a user-only skill. Close those holes without building a shell sandbox.

## Current behavior

Observed on `HEAD` of this checkout, before the uncommitted policy edits. Focused reproductions used `orchestratorExtension` plus `createFakeHost`, and `detectLockedSkillAccess`. Existing suites still pass because they cover inline `GIT_DIR=`, `printenv`, literal `rm .pi/permissions.json`, and the non-bash `grep` tool.

| ID | Observed | Why |
| --- | --- | --- |
| R1 | After a session grant for `git push` in repo A, `export GIT_DIR=<B>/.git; git push` and the `&&` form were allowed with no new prompt. `git -C <B> push` and inline `GIT_DIR=<B>/.git git push` were blocked by B's deny. `export GIT_DIR=/missing; git push` is not covered and today resolves as A's repo. | `analyzeShellCommand` stores `export` in `commandEnv` but reads only the per-segment `env.GIT_DIR` / `env.GIT_WORK_TREE` (`policy.ts` around 1561 and 1584). `gh` already uses `commandEnv.GH_REPO`. `resolveRepoPolicyContext` treats a failed `rev-parse` as "not a git repository" and returns the cwd identity even when `--git-dir` was passed (`policy-files.ts` around 115 and 447). |
| R2 | `printenv` and `printenv OPENAI_API_KEY` require `credential-store:read`. Bare `env`, `export -p`, bare `set`, and `compgen -e` were ordinary. `echo $(cat .env)` and `awk '1' .env` were already blocked. | `detectShellCredentialAccess` special-cases `printenv` and `echo`/`printf`. Bare `env` is stripped as a wrapper, then skipped because no tokens remain (`policy.ts` around 1712–1738). |
| R3 | `rm .pi/permissions.json` is blocked. `rm .pi/perm*.json` and `find .pi -name permissions.json -delete` were allowed. A missing policy file loads as `rules: []` and `failures: []`. Deleting a file that had denies therefore removes those denies on the next reload. | `findPolicyMutationInCommand` matches literal paths only (`policy.ts` around 1628). `loadFile` treats `ENOENT` as a successful empty file (`policy-files.ts` around 447). A malformed or unreadable file already fails closed. |
| R4 | `detectLockedSkillAccess` for bash `grep -r secret skills` and `rg secret .` returned null. The `grep` tool with path `skills` returned the locked skill. `cat skills/<locked>/SKILL.md` was already blocked. | The bash branch only matches a `skills/<name>` token. Ancestor detection (`isSkillsAncestorPath`, skills-root fallback) exists only for non-bash tools (`policy.ts` around 390–543). |

## Required behavior

1. **R1 — Scope exported git identity (high).** On every `git` segment, resolve `GIT_DIR` and `GIT_WORK_TREE` from the segment's inline environment merged with `export` / `unset` state carried from earlier segments in the same command. That includes `export GIT_DIR=...; git push` and `export GIT_DIR=... && git push`. Inline `GIT_DIR=` and `git -C` keep their current target-repo behavior. If either variable is set and the target repository cannot be resolved, block the bash call. Do not authorize it as the current checkout's `git:push` or any other current-repo git capability.
2. **R2 — Classify the printenv twins (high).** These commands require the same `credential-store:environment` approval as bare `printenv`: bare `env`; `export` with `-p`; bare `set`; `compgen -e` and `compgen` with `-e` plus a prefix. Do not classify `env VAR=value command`, `export NAME=value`, or `set` with options (`set -e`, `set -o pipefail`). Do not classify `python` or `node` one-liners.
3. **R3 — Policy-file deletion fails closed only after a real file existed (high).** Block bash that deletes a protected policy file by a literal path, a glob that can match that file's basename in its directory (`rm .pi/perm*.json`), `find` with `-name` or `-iname` matching that basename plus `-delete` or `-exec`/`-execdir` of `rm`, or removal of the directory that contains the file (`rm .pi`, `rm -rf .pi`). A policy file that has never been present in this loader still loads as an empty rule set with no failure. If this loader has already observed that path as present and a later reload finds it missing or unreadable, record a policy-file failure and keep capability execution closed until a valid file loads again. Restoring a valid file clears that failure. Malformed files stay fail-closed, as today.
4. **R4 — Bash searches of locked skills match the grep tool (high).** While a user-only skill is locked, bash blocks when a reader command would search the `skills` root or an ancestor of it. Readers include `grep`, `rg`, `ag`, `ack`, `find`, `fd`, `ls`, `cat`, `head`, and `tail`. A token of `skills`, `.`, or `..`, or an omitted path on one of those readers, is enough. Direct `skills/<locked>/...` stays blocked. `npm test` and other commands that do not name a search root stay allowed. Do not block an interpreter that opens a skill file by string.

## Non-goals

No general shell sandbox. No classification of interpreters, git aliases, `xargs`, or arbitrary `find` expressions beyond R3. No outbound-network policy, reservation rewrite, review-gate or settle-gate change, librarian path change, GitHub auth doc edit, or nested-Markdown change. Static classification will still miss a Python or Node one-liner that prints `.env` or a locked skill.

## Constraints

- Keep the existing public tool names, denial reason shape, and strictest-wins policy precedence. A target-repo deny still beats a current-repo session grant.
- A repository that never created `.pi/permissions.json` must still run ordinary bash. Do not fail closed on first sight of a missing file.
- Do not execute the suspect shell command in order to decide. Classification stays static.
- Tests stay offline. Do not push to a remote, print a real token, or contact Jira.
- The uncommitted edits already in `policy.ts` and `policy-files.ts` are not the baseline and are not evidence that a requirement is done.

## Design decisions

- Use the same carried environment `gh` already uses. Exported `GIT_DIR` is not a different feature from inline `GIT_DIR=`.
- An unresolvable git dir is a deny, not a cwd fallback. Falling back is the bug.
- Secret detection grows only by the named dump commands. Interpreters remain out of scope so the tests cannot be read as "the model cannot read secrets."
- "Never created" and "was present, then disappeared" are different loader states. Only the second fails closed. The loader must remember that it saw `present:` for that path; a process restart that never observed the file is "never created."
- Removing the directory that contains a policy file is deletion of that file. A glob-only check would leave `rm -rf .pi` open.
- Locked-skill bash blocking follows the grep tool's ancestor rule for a fixed reader list, not for every command whose cwd contains `skills/`.

## Test seams

Extend the existing host tests. Do not add a new harness.

- R1: `.pi/extensions/subagent/test/uce-04-permissions-and-scoped-grants.test.ts`, through `orchestratorExtension` and `createFakeHost`, with two temp git repos and a deny in the other repo's `.pi/permissions.json`.
- R2: `.pi/extensions/subagent/test/uce-02-sensitive-classification.test.ts`, through `createPolicySession` or the same host hook used by the existing `printenv` case.
- R3: `.pi/extensions/subagent/test/uce-03-policy-precedence.test.ts` for loader disappearance, and the existing policy-mutation host cases for the shell forms.
- R4: `.pi/extensions/subagent/test/orchestrator-policy.test.ts` via `detectLockedSkillAccess` and, for one production path, the host hook.

## Acceptance criteria

- [ ] **R1:** With a session grant in repo A and a `git:push` deny in repo B, both `export GIT_DIR=<B>/.git; git push origin main` and the `&&` form are blocked by B's deny and do not prompt again. Inline `GIT_DIR=` and `git -C <B>` stay blocked by that deny.
- [ ] **R1 failure:** `export GIT_DIR=/tmp/does-not-exist; git push origin main` is blocked and does not reuse A's grant. The same for a set but unresolvable `GIT_WORK_TREE`.
- [ ] **R2:** `env`, `export -p`, `set`, and `compgen -e` are blocked as `credential-store:environment`. `printenv` still is. `env FOO=1 git status`, `export FOO=bar`, and `set -e` are not credential dumps.
- [ ] **R2 non-goal:** `python3 -c 'print(open(".env").read())'` and `node -e 'console.log(process.env.GH_TOKEN)'` are not classified as credential-store access.
- [ ] **R3:** `rm .pi/perm*.json`, `find .pi -name permissions.json -delete`, `rm .pi`, and `rm -rf .pi` are blocked as policy-file mutation when that directory holds a protected policy file. Literal `rm .pi/permissions.json` stays blocked.
- [ ] **R3 failure:** A fresh session with no policy file still allows ordinary bash such as `npm test`. After a loader has observed a present policy file, deleting it and evaluating another capability fails closed. Writing a valid file back and reloading allows ordinary execution again. An unreadable file stays fail-closed.
- [ ] **R4:** Bash `grep -r secret skills` and `rg secret .` hit a locked skill. Bash `cat skills/<locked>/SKILL.md` still hits. `npm test` does not. The grep tool on path `skills` still hits.
- [ ] **R4 non-goal:** A bash `python` or `node` command that names a locked skill file only inside a quoted string is not required to hit.
- [ ] **Regression:** Existing UCE-02, UCE-03, UCE-04, and orchestrator-policy tests stay green. No new tool name, prompt shape, or network call.

## Verification

From the repository root, after the regressions exist and have been seen failing on `HEAD` for R1–R4:

```sh
node --test --test-concurrency=2 \
  .pi/extensions/subagent/test/uce-02-sensitive-classification.test.ts \
  .pi/extensions/subagent/test/uce-03-policy-precedence.test.ts \
  .pi/extensions/subagent/test/uce-04-permissions-and-scoped-grants.test.ts \
  .pi/extensions/subagent/test/orchestrator-policy.test.ts
node tools/branch-base.mjs
node tools/quality-gate.mjs --stage final_gate --keep-going
git diff --check
```

Record the focused result separately from the full gate. Do not attribute pre-existing gate failures to this change without the same base and environment.

## Open risks

- **Uncommitted delta:** The working tree already contains a cancelled coder's edits to `policy.ts`, `policy-files.ts`, and four test files. Those edits are not this spec and must not be treated as satisfying it until the acceptance criteria above pass against the intended behavior.
- **Restart window:** A new process that never observed the policy file cannot tell deletion from "never created." Fail-closed on disappearance applies only inside a loader that already saw the file present.
- **Reader list:** A locked skill can still be read by a command outside the R4 reader list, or by an interpreter. That is accepted.
- **Find expressions:** R3 does not parse every `find` action. A `find` that deletes the policy file without `-delete` or `-exec rm` can still get through. That is accepted.
