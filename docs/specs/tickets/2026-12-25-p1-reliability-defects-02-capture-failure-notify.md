---
id: "p1rel-02"
status: done
blocked-by: []
---

# p1rel-02: Notify when automatic checkpoint capture fails

**Parent:** [Close the confirmed P1 reliability defects](../2026-12-25-p1-reliability-defects.md)
**Requirements:** R2, Docs (capture-failure sentence only)
**Blocked by:** None
**Status:** done

## What to build

`turn_start` must not swallow a capture failure. `{ status: "error" }` and a thrown filesystem error both call `ctx.ui.notify` with the prefix `Checkpoint capture failed: ` plus the git or filesystem message, push nothing, and resolve so the turn continues. Manual `/checkpoint` uses the same prefix if it throws before returning a `CaptureResult`.

`not-git`, `no-head`, `duplicate`, and a successful create keep their current messages. Do not add an orchestration event. Do not abort the turn.

## Scope

- `.pi/extensions/git-checkpoint.ts` `turn_start` and `/checkpoint` failure handling. A small handler wrapper may accept the capture function so a test can throw.
- `.pi/extensions/subagent/test/git-checkpoint.test.ts` embedded-repo fault, throwing capture, and non-git silence.
- `docs/harness/extensions.md`: one sentence that automatic capture failure notifies instead of succeeding silently.

## Exclusions

No clean-tree baseline (p1rel-01). No new event type. Do not notify for `not-git` or `no-head`. Do not close #13.

## Acceptance criteria

- [ ] `turn_start` in a repository whose worktree contains an embedded `git init` with no commit notifies a message starting with `Checkpoint capture failed:`, pushes nothing, and fulfills.
- [ ] A capture function that throws is reported with the same prefix and also fulfills.
- [ ] A non-git directory does not notify.
- [ ] **Failure case:** on `d7efc42`, the embedded-repo `turn_start` fulfills with no notify because the handler ends in `.catch(() => {})`.

## Validation

Confirm the new case fails on `d7efc42` for that reason, then from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/git-checkpoint.test.ts
```
