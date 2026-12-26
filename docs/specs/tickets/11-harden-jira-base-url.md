---
id: "11"
status: done
blocked-by: []
---

# 11: Harden Jira base URL validation

**Parent:** [PR #4 review-fixes specification](../2026-12-22-pr4-review-fixes.md)
**Blocked by:** None (ticket 12 is an independent track)
**Status:** done (control-character/getConfig follow-up resolved; current evidence below supersedes the prior 33-test green run)

## Requirements
Covers **R1 and R2** with one Jira owner and one shared validation implementation. Centralize the fix in `requireBaseUrl`: inspect the trimmed raw base URL for every literal `?` and `#`, including empty trailing delimiters, and reject them before `readToken` or `fetchImpl`. Use fixed, non-echoing errors for malformed URLs and all validation failures.

No thrown or rejected error, Jira tool `content`, or serialized `details` may expose the raw input, embedded username/password, bad port, or other secrets. Retain an actionable message directing the caller to set `JIRA_BASE_URL` or pass `baseUrl` as a valid HTTP(S) URL without userinfo, query strings, or fragments. Preserve percent-encoded path data, valid HTTP(S) context paths, exact `/rest/api/2/<endpoint>` construction, and existing per-request query parameters.

Add focused regressions before implementation and record their failure at reviewed SHA `d2b2a0c` for the raw-error echo and accepted empty delimiters; already-correct positive controls must be recorded as such rather than artificially forced to fail.

## Owned files
Implementation changes are limited to:
- `.pi/extensions/jira/jira_client.mjs`
- `.pi/extensions/subagent/test/jira.test.ts`

Local planning files under `docs/specs/`, including this ticket, are coordination records rather than implementation scope. This ticket owns no orchestrator or compaction file.

## Exclusions
Do not add Jira tools, schemas, configuration keys, credential handling, network policy, or result fields. Do not change valid requests, unrelated validation or formatting, compaction behavior, snapshots, gates, or unrelated documentation. Ticket 12's files are explicitly out of scope; use no live Jira traffic.

## Acceptance criteria
- [x] The malformed dummy-user/dummy-password/bad-port fixture leaks neither the complete raw URL nor any credential, port, or other secret sentinel through direct `createJiraClient`/`jiraRequest` errors, visible tool `content`, or the complete serialized `details` result; the safe error remains actionable and mentions both configuration seams and the HTTP(S)/userinfo/query/fragment rules.
- [x] Every invalid base URL, including malformed URLs and nonempty/empty literal `?`/`#` fixtures with trailing `?` and `#`, uses the safe R1 error path and causes zero token reads and zero fetches; validation order is proved with a nonexistent token path and a fetch spy.
- [x] Valid HTTP and HTTPS base URLs with context paths preserve `%3F` and `%23` without decoding and produce the exact `/rest/api/2/<endpoint>` suffix in captured fetch URLs; existing per-request query generation still works.
- [x] The new regressions were added first and their reviewed-SHA results were recorded: the R1 echo and R2 empty-delimiter cases fail at `d2b2a0c` for the documented reasons, while valid-request positive controls are identified separately.
- [x] The focused Jira suite passes with all pre-existing tests and the new R1/R2 regressions, without changing the public tool content/details shapes.

## Validation
Use offline deterministic tests with dummy secrets, a nonexistent temporary token path, `createFakeHost`/`host.callTool`, and fetch spies. Inspect complete serialized errors, not only their top-level message.

Tickets 11 and 12 have **two independent owners**. From the checkout root, the coordinator runs the following setup **exactly once before the parallel track tests**; neither owner repeats it:

```sh
bash .pi/extensions/subagent/test/setup-deps.sh
```

After that single setup, this owner runs exactly:

```sh
node --test .pi/extensions/subagent/test/jira.test.ts
```

Ticket 11 and ticket 12 may run those track suites in parallel. Integrated verification belongs exclusively to ticket 13 after both tracks finish.

## Evidence
- Reviewed SHA `d2b2a0c09f5149d447ccd141d5d4e4a7eefe1c05` confirmed with `git rev-parse HEAD`; dependency setup was not repeated.
- **Superseded initial evidence:** the baseline passed 10/10; the initial regressions failed 7 with 14 passes; and the initial shared-validation fix passed 21/21. Those results predate this review follow-up and are not current green evidence.
- **Follow-up red before the C0/deferred-construction fix:** `node --test .pi/extensions/subagent/test/jira.test.ts` ran 24 tests: 21 passed and 3 failed. Both trailing-ESC leaf cases (env and explicit `baseUrl`) and their parent failed because the complete serialized direct error exposed `dummy-private` from the deferred URL error's own `input` after a valid token read. The delimiter-free malformed fixture already passed with the existing safe parser catch, so mutation proof was used rather than artificially forcing it red.
- **Original-echo mutation proof:** the delimiter-free dummy-user/dummy-password/bad-port fixture contains no `?` or `#` and therefore exercises the parser catch. Temporarily restoring only the original echoing catch in memory and running `node --test --test-name-pattern='R1: malformed URL errors' .pi/extensions/subagent/test/jira.test.ts` produced 0/4 passing (direct client, direct request, tool content/details, and parent all failed), detecting the raw URL and credentials. The client was restored byte-for-byte (SHA-256 `da4e20da125f2d608649f3413e252a875fea9843313406e8b52a3871418078ff`).
- **Superseded C0/deferred-construction green:** the focused command passed **24/24 tests** before the whitespace-tolerance follow-up. Full direct-error own-property serialization (including `input`), tool `content`/complete `details`, nonexistent-token/fetch order checks, trailing-ESC env and explicit-base cases, and valid HTTP/HTTPS encoded-context-path/exact-endpoint/query controls all passed.
- **Whitespace-tolerance red before the trimmed-control fix:** `node --test .pi/extensions/subagent/test/jira.test.ts` ran 32 tests: 25 passed and 7 failed. All six env/explicit-`baseUrl` leading/trailing CRLF, LF, and tab cases, plus their parent, failed with the fixed invalid-base-URL message. The exhaustive non-trimmable-C0 control test passed before the fix, confirming that those rejections were already correct.
- **Superseded whitespace-tolerance green:** the focused command passed **32/32 tests** before the direct-`getConfig` review follow-up. Surrounding whitespace tolerance was deliberate: env and explicit `baseUrl` values padded with CRLF, LF, or tab (and spaces) produced the exact trimmed-base `/rest/api/2/project` fetch URL, one fetch, and one token-file read.
- **`getConfig` regression red before restoring trim:** `node --test .pi/extensions/subagent/test/jira.test.ts` ran 33 tests: 32 passed and 1 failed. The new direct exported-`getConfig` test failed because `" https://jira.example.com/context/ \r\n"` remained padded instead of returning `https://jira.example.com/context`; the custom padded `JIRA_TOKEN_FILE` was still trimmed correctly.
- **Superseded direct-`getConfig` green:** the focused command passed **33/33 tests** after restoring the `getConfig` trim. The direct regression proved that padded `JIRA_BASE_URL` was trimmed before trailing-slash removal, a padded custom `JIRA_TOKEN_FILE` was still trimmed, and an omitted token file still used `DEFAULT_TOKEN_FILE`.
- **Control-before-slashes red before the `getConfig` guard:** `node --test .pi/extensions/subagent/test/jira.test.ts` ran 42 tests: 39 passed and 3 failed. The new env tab (`.../context\t/`) and newline (`.../context\n//`) leaf cases and their parent failed because the direct request read the token once (`1 !== 0`) instead of rejecting before I/O. The explicit-`baseUrl` and ESC cases already rejected correctly; the mixed-surrounding-whitespace and direct padded-clean `getConfig` positive controls also passed before the fix.
- **Current green after preserving controlled values for validation:** the focused command passed **42/42 tests**. `getConfig` still trims first and strips trailing slashes from clean values, but leaves a trimmed value containing C0 controls unstripped so `requireBaseUrl` rejects it instead of trimming away an embedded control after slash removal. For both env and explicit `baseUrl`, tab/newline/ESC immediately before one or more trailing slashes now produce the fixed non-echoing message at direct and tool seams with zero counted token reads and zero fetches; tool `content` and complete serialized `details` are safe. Mixed surrounding whitespace (`" \r\nhttps://jira.example.com/context/ \t\n"`) remains accepted at both seams and fetches exactly `https://jira.example.com/context/rest/api/2/project` with one token read and one fetch. Direct `getConfig()` still returns the trimmed, trailing-slash-stripped clean URL and preserves token-file handling. `requireBaseUrl`, literal `?`/`#` rejection, fixed messages, and URL construction before `readToken` were not changed. Temporary token files and fetch spies only; no setup rerun or live traffic.
