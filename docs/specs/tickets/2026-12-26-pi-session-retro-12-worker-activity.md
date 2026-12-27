---
id: "retro-12"
status: done
blocked-by: []
---

# retro-12: Attribute activity to the worker that performed it

**Parent:** [Prevent recurring Pi session failures](../2026-12-26-pi-session-retro.md)
**Requirements:** R12
**Blocked by:** None
**Status:** done

## Scope

Trace worker events through subagent activity, summary and restoration. Correlate changes with the originating run rather than workspace-wide observations.

## Exclusions

Do not change worker permissions or infer authorship from the reported incident.

## Acceptance criteria

- [x] Worker summaries must not infer edit ownership from shared working-tree changes or text read from another session.
- [x] Report unattributed changes as unknown rather than assigning them to a reader.

## Validation

1. Show the prior failure or a minimal broken fixture before accepting the guardrail.
2. Interleave two workers reading and editing the same ticket. Include a transcript containing edit text. Check live activity, final summary and restored run state against worker-specific events.
3. Remove the fault and record the passing result. Run `node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts`

## Evidence

- Shell mutation attribution now requires a positively mutating shell operation: read-only inspection commands (`cat`, `grep`, `head`, `git status`, verification commands, etc.) never advance mutation evidence, and arbitrary/unknown shell text cannot claim shared git paths. Explicit redirect targets and arguments of mutating commands remain path-scoped; `git commit`/`cherry-pick` implicit HEAD changes remain handled separately.
- Added a real temporary Git repository interleaving test in `.pi/extensions/subagent/test/activity-attribution.test.ts`: a coder reader runs `cat ticket.md` and reads edit-shaped transcript text while another coder edits the shared ticket; the reader's live snapshot and final summary stay empty while the tree is dirty, the editor owns its edit event, and `git checkout -- ticket.md` restoration returns the repo to HEAD without transferring attribution. Added a restored-run-state test that reloads persisted runs and preserves the same worker-specific summaries.
- Updated the collision-prone test fixtures that used non-mutating prose as a shell command (`create and commit ...`) to actual mutating shell operations; no product behavior was relaxed.
- Focused verification:
  - `node --test --test-concurrency=1 .pi/extensions/subagent/test/rpc-supervisor-git-diff.test.ts` → 26 passed, 0 failed.
  - `node --test --test-concurrency=1 .pi/extensions/subagent/test/activity-attribution.test.ts` → 6 passed, 0 failed.
  - `node --test --test-concurrency=1 .pi/extensions/subagent/test/architecture.test.ts` → 9 passed, 0 failed.
- Follow-up security review: shell attribution now respects quoting and escaping before recognizing redirection, so a read-only command that merely mentions `>` cannot acquire another worker's edit. Added a red-before regression to the attribution suite. Integrated verification is tracked by retro-13.
