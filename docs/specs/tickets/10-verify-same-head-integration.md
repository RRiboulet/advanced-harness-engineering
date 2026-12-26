---
id: "10"
status: blocked
blocked-by: ["07", "08"]
---

# 10: Verify the same head with integration checks, both reviews, and CI

**Parent:** [Amended Brave web-tool specification](../2026-12-20-brave-web-tool-fixes.md)
**Blocked by:** 07, 08 (both done; retained as dependency history). **Current blockers:** publication of the new local head, then matching committed-head CI plus both required reviews.
**Status:** blocked — local pre-publication checks passed; publication is authorized but has not been performed, and same-committed-head integration remains pending.
**External approval:** The maintainer explicitly said **“approve all continue”** for the Brave numeric limits and consistent URL/credential rejection policy; that approval is recorded in the parent specification and tickets 07/08. The user has now authorized **publication only** (a normal push updating PR #2), not a merge. This delegated remediation is explicitly local-commit-only, so it has not pushed. CI and both same-head reviews remain pending.

## What to build
Covers the final same-head integration gate for **R6–R9**, amendment items **6–9**, and the R8 Markdown line-ending follow-up. Tickets 06, 07, 08, and 09 are done and numeric approval is recorded. Earlier working-diff reviews are complete; the Markdown follow-up still needs same-head review. Publish the authorized local commit, then verify that exact committed head with offline checks, both required reviews, and PR #2 CI.

## Scope
- Record `git rev-parse HEAD` beside the results. Use linked Pi dependencies and mocked fetch only; compare any unrelated failure with the same base and environment.
- Pre-commit evidence applies to the working diff based on `97a5d2a`, not to a matching published commit. Record the integration commit SHA with `git rev-parse HEAD` immediately after committing. Remote PR #2 head remains `1851f62` until the authorized publication is performed.
- Require both `reviewer` and `security-reviewer` to review that exact head. Compare it with PR #2's `headRefOid` and require successful CI for the same head.
- Resolve any shared `web-search.ts`/test conflicts from tickets 07 and 08 without dropping feature hunks; their shared files are a coordination risk, not a reason to add artificial dependencies between those tickets.

## Exclusions
No merge, force-push, tracker publication, live Brave/Jina/user URL traffic, or new setup step is authorized. A normal push updating PR #2 is authorized, but the current local-only instruction forbids performing it in this delegated task. Do not rely on approvals or green checks from `1851f62` or another earlier tip.

## Acceptance criteria
- [x] Tickets 06 and 09 are complete and the maintainer numeric/destination approval is recorded.
- [x] Tickets 07 and 08 are complete. Earlier on the working tree based at recorded head `97a5d2a`, 173 focused web-search/extension-load tests passed, the branch checker reported `correct`, and the full quality gate passed with 1,799 passed and 0 failed; those historical outcomes are distinct from the latest focused result below.
- [x] The Markdown follow-up is complete on that working-tree base: all 12 targeted direct/Jina LF/CRLF/lone-CR tests and all 185 focused web-search/extension-load tests pass, and `git diff --check` is clean.
- [ ] The authorized verified diff is published at the committed head used for the final reviews and CI. Publication permission is granted, but no push has yet been performed under the local-only instruction.
- [ ] Both `reviewer` and `security-reviewer` review that exact published committed head, and PR #2 CI reports success for the same `headRefOid`. Working-diff clearances do not satisfy this criterion; the remote head remains `1851f62`.
- [ ] **Failure case:** if either review requests changes or the head moves, repeat the affected offline checks, both reviews, and CI on the new head. Do not reuse earlier approvals/checks, force a green result, or merge.

## Verification record
- Earlier recorded evidence was for the working tree on committed head `97a5d2a` with uncommitted changes, not for a clean or published committed head. The new integration commit SHA must be recorded after commit and before publication.
- Earlier focused result: **173 passed**. Earlier full `final_gate`: **1,799 passed, 0 failed**. Latest focused result after the Markdown fix: **185 passed, 0 failed**, including 12/12 targeted line-ending tests. `node tools/branch-base.mjs` reported `correct`, and `git diff --check` passed.
- Both `reviewer` and `security-reviewer` earlier cleared blocking findings on the R6–R9 working diff. Neither clearance covers the new Markdown follow-up or a matching published commit.
- Remote PR #2 head remains `1851f62`; no matching committed-head CI or publication is evidenced. Publication is authorized but not yet performed, and the new same-head CI/review gate remains open.
- **Resolved Markdown follow-up:** indented-code termination and oversized-heading trailer removal now use consistent LF, CRLF, and lone-CR boundaries. Direct/Jina regressions preserve indented-code literals, reject unsafe recognized links after code, retain subsequent valid links and optional titles, and remove heading trailers without leaving a stray CR.

## Validation
From the repository root, after the prerequisites above, run exactly:

```sh
bash .pi/extensions/subagent/test/setup-deps.sh
node --test .pi/extensions/subagent/test/web-search.test.ts \
  .pi/extensions/subagent/test/extension-load.test.ts
node --test tools/branch-base.test.mjs
node tools/branch-base.mjs
node tools/quality-gate.mjs --stage final_gate --keep-going
git diff --check
git status --short
git rev-parse HEAD
gh pr view 2 --json headRefOid --jq .headRefOid
gh pr checks 2
```

Record the head beside each result and obtain both reviews on that head. If the recorded head, PR head, review head, or CI head differs, stop and repeat the gate; no merge command is authorized. This tracking update did not run the network commands or publish anything. Publication is authorized but remains unperformed under the local-only instruction; after publishing, rerun the affected checks and both reviews on the exact published commit rather than reusing the working-diff clearances.
