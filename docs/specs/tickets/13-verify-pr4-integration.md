---
id: "13"
status: done
blocked-by: []
---

# 13: Verify PR #4 R1–R3 integration

**Parent:** [PR #4 review-fixes specification](../2026-12-22-pr4-review-fixes.md)
**Blocked by:** 11 and 12 (both implementation tracks must finish first)
**Status:** done (control-character/getConfig follow-up integrated; current evidence below supersedes the prior 193-test green run)

## Requirements
Covers integrated verification for **R1–R3** only after tickets 11 and 12 are complete. Tickets 11 and 12 have **two independent owners**; their coordinator runs `bash .pi/extensions/subagent/test/setup-deps.sh` exactly once before their track suites run in parallel. Those local results are prerequisites, not substitutes for this integrated run.

Run the combined Jira, compaction, and `extension-load.test.ts` suites so strict ESM loading is explicitly verified. Record the actual HEAD and inspect the working diff against reviewed SHA `d2b2a0c09f5149d447ccd141d5d4e4a7eefe1c05` (`d2b2a0c`), including uncommitted tracked edits and untracked files; a HEAD-only or committed-diff check is insufficient.

## Owned files
No implementation files are owned by this verification ticket. Verification evidence may be recorded only in `docs/specs/tickets/13-verify-pr4-integration.md`; any implementation correction returns to ticket 11 or 12.

For diff review, the complete implementation allowlist is the six files owned by tickets 11 and 12: `jira_client.mjs`, `jira.test.ts`, `orchestrator/config.ts`, `orchestrator/index.ts`, `orchestrator-gate.test.ts`, and `orchestrator-compact-snapshot.test.ts` at the paths specified in those tickets. The parent specification and tickets 11–13 under `docs/specs/` are **local planning files**, accounted for separately and never treated as implementation scope or as permission for other spec edits.

## Exclusions
Do not implement fixes, add tests, edit the parent specification or other tickets, commit, publish, merge, or use live Jira/model traffic. Do not treat track-local success, an earlier reviewed-SHA baseline, or a clean committed HEAD as integrated evidence. Any extra implementation path, failing test, strict-ESM failure, or unexplained working-tree path keeps this ticket blocked.

## Acceptance criteria
- [x] Tickets 11 and 12 are complete, and both independent track suites passed after the single shared dependency-setup run; this integrated verification was started only afterward.
- [x] The combined run passes every pre-existing and new R1–R3 test across all four named test files, and `extension-load.test.ts` confirms strict ESM loading remains green.
- [x] The actual `git rev-parse HEAD` result is recorded beside the evidence and compared with reviewed SHA `d2b2a0c09f5149d447ccd141d5d4e4a7eefe1c05`; the review explicitly covers `git diff <reviewed-SHA>` plus `git status --short`, including uncommitted tracked changes and every untracked path.
- [x] Against the reviewed SHA, implementation changes contain only the six owned files listed above. The parent specification and tickets 11–13 are listed separately as local planning files; no other modified, untracked, code, test, or documentation path is present or hidden by an allowlist.
- [x] Both working-tree and reviewed-SHA whitespace checks pass, and the inspected diff preserves valid Jira requests, public content/details shapes, explicit compaction opt-in/null behavior, successful snapshots, and all R1–R3 requirements.
- [x] **Failure case:** any failure or scope mismatch is recorded and returned to the owning track; integration is rerun after correction rather than reusing stale green evidence or publishing a result.

## Validation
From the checkout root, after both blockers finish and their single pre-parallel setup/track runs are recorded, run exactly:

```sh
git rev-parse HEAD
node --test .pi/extensions/subagent/test/jira.test.ts \
  .pi/extensions/subagent/test/orchestrator-gate.test.ts \
  .pi/extensions/subagent/test/orchestrator-compact-snapshot.test.ts \
  .pi/extensions/subagent/test/extension-load.test.ts
git diff --check
git diff --check d2b2a0c09f5149d447ccd141d5d4e4a7eefe1c05
git diff --name-status d2b2a0c09f5149d447ccd141d5d4e4a7eefe1c05
git diff d2b2a0c09f5149d447ccd141d5d4e4a7eefe1c05
git status --short
```

`git diff <reviewed-SHA>` includes uncommitted edits to tracked files; `git status --short` supplies the untracked-path inventory, whose contents must also be inspected. Compare both outputs with the separate implementation and local-planning allowlists above. Record the head and actual outcomes without changing this ticket's blocked status until every criterion is observably satisfied.

## Evidence
- Prerequisites: tickets 11 and 12 are done. Ticket 11's current focused run passed 42/42 Jira tests; ticket 12's recorded post-setup track run passed 124/124 gate/compaction tests. The coordinator's single shared dependency setup was not repeated.
- `git rev-parse HEAD` returned `d2b2a0c09f5149d447ccd141d5d4e4a7eefe1c05`, exactly matching the reviewed SHA.
- **Superseded prior green:** the earlier combined runs passed 181/181 before the ticket-11 parser-catch/C0 review follow-up, 184/184 before the whitespace-tolerance follow-up, 192/192 before the direct-`getConfig` follow-up, and 193/193 before the control-before-trailing-slashes follow-up. They are retained only as history and are not current integration evidence.
- **Current integrated green:** after guarding `getConfig` trailing-slash removal when the trimmed value contains C0 controls, the required combined four-file `node --test` command passed **202/202 tests** (6 suites, 0 failed, 0 cancelled, 0 skipped), including all R1–R3 regressions and strict ESM extension/module loading. For both env and explicit `baseUrl`, tab/newline/ESC before one or more trailing slashes reject with the fixed safe message before any counted token read or fetch, and Jira tool `content`/complete `details` remain safe. The direct padded-clean `getConfig` case still returns the trimmed, trailing-slash-stripped base URL with unchanged token-file handling. Mixed surrounding whitespace (`" \r\nhttps://jira.example.com/context/ \t\n"`) is accepted at both seams and fetches exactly `https://jira.example.com/context/rest/api/2/project` with one token read and one fetch. The pre-fix focused red run was 39 passed/3 failed out of 42: env tab and newline cases and their parent failed on an unexpected token read; explicit-base, ESC, and positive controls already passed.
- `git diff --check` and `git diff --check d2b2a0c09f5149d447ccd141d5d4e4a7eefe1c05` both exited 0.
- `git diff --name-status d2b2a0c09f5149d447ccd141d5d4e4a7eefe1c05` listed exactly the six allowlisted implementation files. `git status --short` listed those six modified files plus exactly four untracked local planning files: the parent specification and tickets 11–13. There were **0 unexpected paths**.
- The complete reviewed-SHA diff and all four untracked planning files were inspected. The changes preserve valid Jira request construction and public content/details shapes, explicit compaction opt-in and `null` behavior, successful compaction snapshots, and the R1–R3 requirements. No failure or scope mismatch remains; no setup rerun, commit, push, or live traffic was used.
