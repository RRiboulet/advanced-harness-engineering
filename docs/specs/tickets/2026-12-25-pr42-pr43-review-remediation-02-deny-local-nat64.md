---
id: "pr43-01"
status: done
blocked-by: []
---

# pr43-01: Deny the local-use NAT64 prefix before fetch

**Parent:** [Remediate PR #42 and PR #43 review blockers](../2026-12-25-pr42-pr43-review-remediation.md)
**Requirements:** R2, R2 regression, Comments (NAT64 check and DNS-rebinding comment)
**Blocked by:** None
**Status:** done

## What to build

Deny every address in `64:ff9b:1::/48` inside `isBlockedIPv6`, before `fetch`, for a direct target and for each redirect hop. Do not hand that URL to Jina. Keep the existing error text, "Destination address is not allowed." Deny the whole prefix, including when the embedded IPv4 would be public. Do not add a second IP parser.

Leave `64:ff9b::/96` as it is: deny only when the embedded IPv4 is already blocked, and allow it when that IPv4 is public. Do not deny all of `64:ff9b::/16`.

Add one short comment on the NAT64 check: the local-use `/48` is always denied and the well-known `/96` is not. Leave the DNS-rebinding comment unchanged.

## Scope

- Worktree `.worktrees/fix/http-destination-authorization` on `fix/http-destination-authorization` at `22af9cd`. Do not recreate it.
- `.pi/extensions/web-search.ts`: `isBlockedIPv6` and the NAT64 comment.
- `.pi/extensions/subagent/test/web-search.test.ts`: mocked-`fetch` cases for the local-use prefix, a redirect onto it, and the two well-known `/96` regressions.

## Exclusions

No checkpoint restore change (pr42-01). Do not edit `jira_client.mjs` or route Jira through `assertAllowedDestination`. No 6to4 (`2002::/16`) or Teredo (`2001::/32`) special case. Do not unwrap a caller-supplied `https://r.jina.ai/...` URL. No new dependency, export, error code, or connect-time DNS pin. Tests must not contact Jina or any other network host, and must not set `FETCH_PROVIDER=direct` when asserting the `jina` provider. Do not merge, push, close #20, or add the parent spec to this branch.

## Acceptance criteria

- [ ] A mocked `web_fetch` of a `64:ff9b:1::/48` literal embedding a private address, a loopback address, or a public address makes zero `fetch` calls for provider unset, `direct`, and `jina`.
- [ ] A public 302 whose `Location` is in that prefix is fetched once for the public hop and not for the prefix, then rejects with the existing denial.
- [ ] **Failure case:** on `22af9cd`, before the fix, the new local-use test calls `fetch`. After the fix, `64:ff9b::/96` embedding a private address still makes zero calls, and `64:ff9b::/96` embedding a public address is still requested.
- [ ] The NAT64 comment distinguishes the always-denied `/48` from the embedded-IPv4 `/96`. The DNS-rebinding comment is unchanged.

## Validation

Confirm the new local-use case calls `fetch` on `22af9cd`, then from the PR #43 worktree:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/web-search.test.ts
```

Existing destination and redirect tests must still pass. Do not run the Jira file unless `jira_client.mjs` was edited.
