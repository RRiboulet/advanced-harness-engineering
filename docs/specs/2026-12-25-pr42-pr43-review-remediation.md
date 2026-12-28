# Remediate PR #42 and PR #43 review blockers

Scope: the two confirmed merge blockers from the 2026-12-25 review. No other change.

- [PR #42](https://github.com/RRiboulet/advanced-harness-engineering/pull/42), `fix/checkpoint-restore-deletions` at [`41a3b1b`](https://github.com/RRiboulet/advanced-harness-engineering/commit/41a3b1bce9569290986cb08b2045c8f84600de47), worktree `.worktrees/fix/checkpoint-restore-deletions`. Issue #11.
- [PR #43](https://github.com/RRiboulet/advanced-harness-engineering/pull/43), `fix/http-destination-authorization` at [`22af9cd`](https://github.com/RRiboulet/advanced-harness-engineering/commit/22af9cd54ab451399e11fb8a49081f22db0d8f41), worktree `.worktrees/fix/http-destination-authorization`. Issue #20.

Base for both is `origin/dev` at `ae5e1d1768a4a98c6871f878181b4471e67c1ebf`, never `main`. The diffs do not overlap. This spec does not authorize a merge.

## Objective

Make PR #42 restore omitted tracked paths even when one of those paths cannot exist because an ancestor is a file, and make PR #43 deny the local-use NAT64 prefix before any request. Keep the behavior both PRs already got right.

## Current behavior

Observed on 2026-12-25 against the SHAs above, with temporary git repos and a mocked `fetch`. No live Jina or third-party request was made.

**R1, PR #42.** `restoreSnapshot` lists the checkpoint, `HEAD`, and the index from the repo root with `git ls-tree --full-tree`, checks out only after that listing succeeds, and then deletes tracked paths the checkpoint omitted. `lstat` skips `ENOENT` and returns `ok: false` for every other error, including `ENOTDIR`. That aborts the loop after checkout.

A real capture reproduced it. Commit `dir/child.txt` and `z.txt`, delete both, capture, then recreate `z.txt` and replace `dir/` with a regular file. Restore returned `ok: false` with `ENOTDIR: not a directory, lstat '.../dir/child.txt'`, and `z.txt` still held the recreated text. The same `ENOTDIR` occurs when the capture itself records a file at `dir` while `HEAD` still lists `dir/child.txt`: paths ordered before that entry are deleted, then the function reports failure. The happy path still works: an omitted tracked file recreated as a file is removed, and a post-checkpoint untracked file is kept.

**R2, PR #43.** `isBlockedIPv6` applies the embedded-IPv4 check only when the first six groups match `64:ff9b::/96` (`groups[2]` through `groups[5]` are zero). `64:ff9b:1::/48` does not match, so it is allowed. A mocked `web_fetch` called `fetch` for a literal in that prefix whose last 32 bits were a private address, and followed a public 302 to that same prefix. The well-known prefix still rejects an embedded private address and still allows an embedded public address. Decimal, hex, short, octal, and trailing-dot IPv4 forms are normalized by this Node URL parser and rejected before `fetch`. A local Jira stub returning 302 was not followed; the error omitted the token and `Location`.

## Required behavior

Normative. A passing existing test does not cover a case it never ran. New tests must fail on the current PR heads for the reasons above before the production change.

### R1 — An omitted path that cannot exist is skipped, and restore continues

`ENOTDIR` from `lstat` means an ancestor is not a directory, so the omitted path is absent. Treat it like `ENOENT`: do not delete anything for that path, do not fail the restore, and continue with the remaining omitted tracked paths. This applies whether checkout ran or was skipped for an empty checkpoint tree.

Return `ok: true` when every omitted path was either removed or already absent, including absent because of `ENOTDIR`. Do not delete an untracked file that now occupies a former directory path. That file is still the accepted `mv` residual. A path that resolves outside the repo remains a hard error and is still refused before this skip. `EACCES` and other `lstat` or unlink failures stay hard errors and still stop the loop.

- **Boundary / acceptance:** Through `captureShadowSnapshot` and `restoreSnapshot` on a temporary git repository: after the post-capture file-for-directory setup above, restore returns `ok: true`, `z.txt` is gone, and the untracked file at `dir` remains with its bytes. When the capture itself stored `dir` as a file and omitted `a.txt`, restore returns `ok: true`, `a.txt` is gone, and `dir` has the captured file contents. No deletion occurs for an invalid sha.
- **Verify:** extend `.pi/extensions/subagent/test/git-checkpoint.test.ts` on the PR #42 worktree.

### R2 — The local-use NAT64 prefix is denied before a request

Deny every address in `64:ff9b:1::/48` (RFC 8215) inside `isBlockedIPv6`, before `fetch`, for a direct target and for each redirect hop. Do not hand that URL to Jina. The denial uses the existing "Destination address is not allowed." error. Do not add a second IP parser.

Keep the well-known `64:ff9b::/96` rule as it is: deny only when the embedded IPv4 is already a blocked address, and allow it when the embedded IPv4 is public. Do not deny all of `64:ff9b::/16`.

- **Boundary / acceptance:** With `fetch` mocked and no live lookup of a public host, `web_fetch` of a `64:ff9b:1::/48` literal embedding a private address, a loopback address, or a public address makes zero `fetch` calls for provider unset, `direct`, and `jina`. A public 302 whose `Location` is in that prefix is fetched once for the public hop and not for the prefix, then rejects. `64:ff9b::/96` embedding a private address still makes zero calls. `64:ff9b::/96` embedding a public address is still requested. Tests must not set `FETCH_PROVIDER=direct` when asserting the `jina` provider; that variable forces direct and hides the Jina URL.
- **Verify:** extend `.pi/extensions/subagent/test/web-search.test.ts` on the PR #43 worktree.

## Non-goals

- Do not merge either PR, close #11 or #20, or open a third PR. Land each fix as further commits on its existing branch.
- Do not start OS isolation (#21), and do not change git, gh, MCP, or librarian destination checks.
- Do not remove the accepted residuals: a plain `mv` of an untracked file stays; `fetch` may resolve DNS again at connect time; an operator-configured `JIRA_BASE_URL` stays allowed when internal; Jira still refuses 3xx without echoing the token or `Location`. No new dependency, and no connect-time DNS pin.
- Do not special-case 6to4 (`2002::/16`) or Teredo (`2001::/32`). Do not unwrap a caller-supplied `https://r.jina.ai/...` URL whose path contains a private URL.
- Do not make restore transactional. A real unlink or `lstat` failure after checkout may still leave earlier deletions applied.
- Do not retitle the stale test at `git-checkpoint.test.ts:316` unless a hunk already touches it. Do not edit `jira_client.mjs` for this spec.
- Do not add this spec file to either feature branch.

## Constraints

- Each fix stays in its current worktree. Do not recreate the worktrees and do not mix the two diffs.
- Tests stay offline. Checkpoint tests use a temporary git repo and the real capture and restore functions. Destination tests mock `fetch` and must not contact Jina or any other network host.
- `restoreSnapshot`'s result shape stays `{ ok: true }` or `{ ok: false, error }`. `web_fetch` keeps its current denial text.
- The outside-repo refusal, checkout-before-delete order, `--full-tree` listings from the repo root, and the empty-tree skip of checkout stay as they are on `41a3b1b`.

## Interface and data decisions

- Skip `ENOTDIR` at the existing `lstat` catch in `restoreSnapshot`. Do not delete the ancestor file to get the child out of the way.
- Deny `64:ff9b:1::/48` as a prefix, not only when its embedded IPv4 is private. The prefix is local-use and not globally routable, including when the embedded address would be public. The well-known `/96` check stays embedded-IPv4-based because that prefix is a different, globally used range and does not overlap this `/48`.
- One short comment on `restoreSnapshot` states that `ENOTDIR` is absence, not a failed restore. One short comment on the NAT64 check states that the local-use `/48` is always denied and the well-known `/96` is not. Leave the DNS-rebinding comment in place.
- No new export, error code, dependency, or environment variable.

## Failure cases

- `ENOTDIR` on the first omitted path must not preserve a later omitted tracked file and must not return `ok: false`.
- Skipping that path must not delete the untracked file that replaced the directory.
- An invalid sha, or a failed checkout, still deletes nothing. A post-checkpoint untracked file in an unrelated path is still kept.
- A direct local-use NAT64 URL and a redirect to one must not call `fetch` for that address, including when the embedded IPv4 is public.
- Tightening the local-use prefix must not start denying `64:ff9b::/96` when the embedded IPv4 is public, and must not stop denying it when the embedded IPv4 is private.
- A Jira 302 still produces one request and an error without the token or `Location`. This spec does not change that code; do not "fix" it by routing Jira through `assertAllowedDestination`.

## Acceptance criteria

- [ ] **R1:** The two capture/restore cases in R1 return `ok: true` with the end states described there. The new test fails on `41a3b1b` with `ENOTDIR` and a surviving later omitted file before the fix.
- [ ] **R1 regression:** The existing git-checkpoint suite still passes, including invalid sha, failed checkout, untracked preservation, and restore from a subdirectory.
- [ ] **R2:** The local-use prefix cases in R2 make no `fetch` to that prefix for unset, `direct`, and `jina` providers, and a public redirect to the prefix stops after the public hop. The new test fails on `22af9cd` by calling `fetch` before the fix.
- [ ] **R2 regression:** Well-known NAT64 embedded private stays denied. Well-known NAT64 embedded public is still fetched. Existing web-search destination and redirect tests still pass.
- [ ] **Comments:** The two comments in Interface and data decisions are present, and the DNS-rebinding comment is unchanged.

## Verification

From each worktree, after the new test has been seen failing on the current head:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/git-checkpoint.test.ts
node --test --test-concurrency=8 .pi/extensions/subagent/test/web-search.test.ts
```

Run the Jira file only if `jira_client.mjs` was edited, which this spec forbids:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/jira.test.ts
```

Record the focused results separately. Do not attribute an unrelated failure to this change. `node tools/branch-base.mjs` remains the branch check before any later push; this spec does not require a push.

## Open risks

- A real `EACCES` or unlink error after checkout can still report failure with earlier deletions already applied. Closing that would be a transactional restore, which this spec does not require.
- DNS rebinding after a public lookup remains unpinned.
- 6to4 and Teredo addresses are still allowed. A caller-supplied Jina reader URL with a private URL in the path is still a public-host request. Neither was a confirmed blocker in this review.
- Denying all of `64:ff9b:1::/48` also denies a local NAT64 translation of a public IPv4. That is intentional.
- These checks follow this Node process's URL parser. A different parser that does not normalize non-canonical IPv4 is outside this spec.
