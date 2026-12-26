# Remediate PR #44 review findings

[PR #44](https://github.com/RRiboulet/advanced-harness-engineering/pull/44) · `fix/p1-reliability-defects` at `29a4ca3` · reviewed against `dev` at `d7efc42`.

## Objective and scope

Prevent concurrent todo writers from losing updates, keep private todos private, replace only the intended instruction file, and make each clean turn recoverable by fork. Cover all five findings and the missing real writer-crash test. This supplements [the P1 reliability spec](2026-12-25-p1-reliability-defects.md), specifically its R1, R3, R4 and R6. Requirement numbers below are local to this review.

R1–R6 describe the original review at `29a4ca3`. R1–R5 specify fixes; R6 is a verification gap, not a claim that the original rename loses data. [The follow-up review](#follow-up-review-at-c5bdb9b) covers four findings against the pushed remediation `c5bdb9b`. R7–R10 extend the earlier requirements without renumbering them or changing completed tickets.

## Requirements and acceptance criteria

### R1 — Serialize stale todo lock reclamation (high, #14)

**Current behavior.** In `.pi/extensions/todos.ts`, `unlinkIfTokenUnchanged` reads the lock, compares its token, then separately unlinks the pathname. Two processes can both read dead token T. A removes T and acquires live token A; B's delayed unlink removes A, and B can acquire while A is writing. `setBeforeStaleUnlink` runs before the final read, so the existing replacement test misses this window.

**Required behavior.** Coordinate reclamation across processes so a decision about T cannot remove or displace any successor. Acquisition, release and recovery must preserve mutual exclusion. An extra token read, an in-process mutex or moving an unchecked live lock aside is insufficient. Preserve owner-only release, immediate dead-pid recovery, refusal of live pids and the existing `EPERM` policy. A failed or killed reclaimer must not strand a permanent guard.

- **Boundary / acceptance:** In a temporary todo directory start two independent contenders for one dead owner's lock. Use process barriers, not sleeps, to delay a stale decision across another contender's acquisition. Exercise the gap after the old final comparison; if the fix serializes earlier, demonstrate that the competitor cannot pass that boundary. Hold the winner inside the mutation. The loser must neither enter nor change the winner's token while held. After release, retry successfully and verify both successful updates survive. Kill a paused reclaimer and verify a fresh contender can recover without manual cleanup. Bound waits and clean up only test children.
- **Verify:** `node --test --test-concurrency=8 .pi/extensions/subagent/test/todos-tool.test.ts`

### R2 — Preserve private todo permissions throughout replacement (high, #15)

**Current behavior.** `writeTodoFile` opens the sibling stage with `fs.open(tempPath, "wx")`. With umask `022` it can expose serialized content as `0644` before rename, then replace a `0600` live file with that mode.

**Required behavior.** For existing regular todos on POSIX, start with restrictive permissions before writing any content. Preserve the existing read/write/execute permission bits on the staged file before its final sync and rename. Never grant broader access while staging. If the existing mode cannot be determined or applied, fail before replacement, keep the old bytes and mode, and publish no mutation event.

- **Boundary / acceptance:** Run a real todo update under umask `022` in an isolated child. With a `0600` todo, check the creation mode, inspect the populated stage at `setBeforeTodoRename`, and check the new live file: no group or other access at any point. Verify the new body and one success event. Repeat with `0640` to prove preservation rather than hard-coding `0600`. Inject a mode-setting failure and assert the unchanged original and no event.
- **Verify:** `node --test --test-concurrency=8 .pi/extensions/subagent/test/todos-tool.test.ts`

### R3 — Resolve instruction paths physically before replacement (high, #19)

**Current behavior.** In `scripts/install.sh`, `resolve_real_file` uses logical `cd` followed by `pwd -P`. Bash may simplify `link/..` before traversing a directory symlink. Reading the requested path and renaming over the computed path can then affect two different files.

**Required behavior.** Resolve relative symlink targets from the containing directory and traverse directory components physically, including `..` (for example, `cd -P --`). Use the same physical destination for reading, mode lookup, sibling staging and replacement, including when the final file is absent. Preserve the symlink chain. Refuse an unresolvable or looping chain without replacing any file.

- **Boundary / acceptance:** In the throwaway `HOME` used by `scripts/test.sh`, create `a/link -> ../b/subdir` and `a/instructions -> link/../AGENTS.md`. Give `a/AGENTS.md` and `b/AGENTS.md` distinct contents and modes. Install through `a/instructions`: only `b/AGENTS.md` gains the block, retaining its original text and mode. Both links and the decoy's bytes and mode stay unchanged. Repeat the install and uninstall through the link; no duplicate block or decoy change. A symlink loop exits non-zero without a replacement.
- **Verify:** `bash scripts/test.sh`

### R4 — Keep fork restore available for duplicate clean turns (medium, #12)

**Current behavior.** In `.pi/extensions/git-checkpoint.ts`, `captureShadowSnapshot` returns the latest checkpoint for a duplicate tree. `turn_start` records only newly created checkpoints. `findByEntryId` matches only the original entry ID, so `session_before_fork` silently skips a later clean turn with a different ID.

**Required behavior.** Associate each distinct clean turn's session entry ID with its existing baseline without a new commit, checkpoint ID or ring slot. Retain the original association. Remove associations when their checkpoint is evicted or the ring is cleared. Preserve the 20-checkpoint cap, `/undo`, manual checkpoint messages and dirty-tree restoration.

- **Boundary / acceptance:** Through the extension handlers in a temporary Git repository, start clean turns at distinct leaf IDs A and B. Assert one created baseline, one duplicate and one ring entry. Edit a tracked file before each fork. Forking at either ID offers restoration; accepting restores the same clean bytes, declining keeps the edit. After eviction by 20 newer distinct checkpoints, neither ID offers that baseline. Repeat the lookup after a session reset with a fresh pair of IDs to prove aliases are cleared independently of eviction.
- **Verify:** `node --test --test-concurrency=8 .pi/extensions/subagent/test/git-checkpoint.test.ts`

### R5 — Leave a missing instruction file absent on failed install (medium, #19)

**Current behavior.** `update_instructions` creates an empty live file with `: >"$file"` before rendering. The missing-input branch is then bypassed. `AGENT_SKILLS_FAILPOINT=instructions-replace` exits non-zero but leaves the empty file behind.

**Required behavior.** Render missing input as empty without creating the live file. Stage beside the resolved destination, apply the normal first-creation mode, sync, then publish by rename. Any failure before publication must leave the target absent. Existing targets retain bytes and mode on failure. A missing target remains a no-op on uninstall; dry-run creates neither stage nor target.

- **Boundary / acceptance:** In a throwaway `HOME`, run `--instructions` with a nonexistent target and `AGENT_SKILLS_FAILPOINT=instructions-replace` scoped to that invocation. Assert non-zero exit and no new directory entry at the target. Repeat through a pre-existing instruction symlink to a missing file in an existing directory: the link survives and its referent stays absent. Retry without the failpoint under umask `022`: the intended file appears with mode `0644` and one complete block. A second run still has exactly one block. Keep existing failure, CRLF, marker validation and dry-run tests passing.
- **Verify:** `bash scripts/test.sh`

### R6 — Prove pre-rename crash safety with a real writer death (coverage, #15)

**Current behavior.** `.pi/extensions/subagent/test/todos-tool.test.ts` throws from `setBeforeTodoRename` in the test process. JavaScript can unwind and release locks; this does not demonstrate hard-kill recovery.

**Required behavior and acceptance:** In a temporary todo directory, save the full original bytes of a `0600` todo with body `kept`. Start an isolated child performing a real tool update. At `setBeforeTodoRename`, after file sync and close, report the stage path over IPC and block. The parent verifies the non-`.md` stage exists, kills only that child with `SIGKILL` on POSIX and waits for confirmed signal exit. Before any retry, assert identical original bytes and mode, no success event and only the original todo in `list`. A fresh writer must reclaim the dead owner's lock and update successfully. Keep the exception test separate. Bound the handshake and reap the child even if an assertion fails.

- **Verify:** `node --test --test-concurrency=8 .pi/extensions/subagent/test/todos-tool.test.ts .pi/extensions/subagent/test/orchestrator-gate.test.ts`

## Follow-up review at `c5bdb9b`

**Objective.** Protect a shared todo directory across Linux network namespaces, prevent startup garbage collection (GC) from exposing or deleting an updated private todo, reject invalid instruction paths consistently, and make the child-process tests reliable under the repository's normal load. R7–R9 are source-traced failure cases; R10 records an observed test failure. The earlier concern about losing a pending checkpoint was not confirmed under Pi's normal event ordering and is not a fifth finding.

### R7 — Serialize writers sharing a directory across network namespaces (high, extends R1)

**Current behavior.** In `.pi/extensions/todos.ts`, `lockGuardKey` identifies a directory by device and inode, but `bindLockGuard` uses a Linux abstract Unix socket. Identical names in different network namespaces can both bind. Two reclaimers can therefore validate dead token T, then one can unlink the other's live replacement. The no-clobber publication of a new lock does not prevent that earlier unlink.

**Required behavior.** All cooperating writers of the same todo on the same local Linux filesystem must share exclusion even when their network namespaces differ. Cover stale validation and removal, publication, mutation and owner release. If coordination cannot be established, fail before changing the lock or todo. Preserve token checks, PID and `EPERM` policy, recovery after process death and independent progress for different todo IDs. A network-namespace-local guard alone is insufficient.

- **Boundary / acceptance:** Extend `.pi/extensions/subagent/test/todos-tool.test.ts` and `todos-child.ts` using a temporary directory, shared PID visibility and two distinct Linux network namespaces. Confirm different `/proc/<pid>/ns/net` identities and the same directory device/inode. Seed a dead token and use IPC barriers around the old comparison/unlink window. While the winner is paused, the loser cannot change its token, enter the mutation or publish success. Release and retry: both successful appends appear exactly once. In a separate run kill the paused holder; a fresh writer recovers without cleanup. Retain the same-namespace and alias tests.
- **Verify:** `node --test --test-concurrency=8 .pi/extensions/subagent/test/todos-tool.test.ts` on a Linux runner permitted to create a private network namespace. Record the namespace identities and test result. If unavailable, explicitly report this check as blocked, not passed via a same-namespace substitute. Do not change host networking or grant privileges as part of the test.

### R8 — Coordinate GC with writers and fail closed on missing replacements (high, extends R2)

**Current behavior.** `session_start` calls `garbageCollectTodos` without the writer lock. After an update reads a closed, expired `0600` todo, GC can unlink it before `readExistingTodoMode`. That function maps `ENOENT` to the new-file path, so `writeTodoFile` can stage and republish the private body as `0644` under umask `022`. GC can also delete a reopened todo based on a stale read.

**Required behavior.** GC must use the same per-todo exclusion as writers, then reread the current record and recheck closed status and expiry before unlinking. Skip a busy or unverifiable candidate without prompting or disrupting session startup. Distinguish intentional creation from replacement at the write boundary. A missing replacement target must produce an error, never a default-mode stage containing the old body, a recreated todo or a success event. Keep normal creation permissions and the existing GC settings, cutoff and event contract.

- **Boundary / acceptance:** In a temporary POSIX store with GC enabled and umask `022`, pause a real reopen/update after reading an expired closed `0600` todo and before mode lookup. Trigger another session's startup GC. The writer retains private stage and live permissions, publishes one success event and leaves an open todo that subsequent GC preserves. Also pause GC after candidate discovery and reopen before its locked decision; GC must not delete the reopened file. If GC wins first, the update fails without recreation. Independently remove the target between the writer's read and mode lookup to test the missing-replacement error and absence of any exposed stage or success event. Verify an uncontended expired closed record is still collected and intentional creation still uses the umask.
- **Verify:** `node --test --test-concurrency=8 .pi/extensions/subagent/test/todos-tool.test.ts .pi/extensions/subagent/test/orchestrator-gate.test.ts` using the real tool and `session_start` handlers, not just the mode helper.

### R9 — Reject intermediate symlink loops before missing-file shortcuts (medium, extends R3 and R5)

**Current behavior.** `scripts/install.sh` checks `! -e` and `! -L` on the entire instruction path before calling `resolve_real_file`. For `a -> b`, `b -> a` and `a/AGENTS.md`, both checks indicate absence. Dry-run reports a planned install and uninstall reports nothing to remove, both with exit status zero. The observed defect by inspection is false success, not a demonstrated overwrite.

**Required behavior.** Validate existing ancestors physically before deciding a target is missing, without creating anything to probe the path. Reject loops, non-directory ancestors and traversal errors with a diagnostic and non-zero status in install, dry-run and uninstall. Preserve success for genuinely missing targets during uninstall and dry-run, and write-through for a valid link to an absent final file. Do not introduce new flags.

- **Boundary / acceptance:** In `scripts/test.sh`'s throwaway `HOME`, create the two-link cycle above. Exercise `--instructions-only "$HOME/a/AGENTS.md"` with `--dry-run`, `--uninstall`, both together and neither. Each fails without modifying links, unrelated files or creating directories, stages or targets. Repeat with a regular file as an intermediate component. Control cases with a genuinely absent parent or leaf succeed without writes in dry-run and uninstall; a normal first install still creates the intended file. Retain final-component loop and decoy tests.
- **Verify:** `bash -n scripts/install.sh && bash -n scripts/test.sh && bash scripts/test.sh`.

### R10 — Make child-process checks reliable under full-suite load (high, verifies R1, R2 and R6)

**Observed behavior.** After restoring the unrelated `skills/tdd/SKILL.md`, validation passed for all 31 skills. `node tools/quality-gate.mjs --stage final_gate` then failed 12 changed tests at `TodoChild.waitFor` in `.pi/extensions/subagent/test/todos-tool.test.ts` with `timed out waiting for child ready`. The same file passed 33/33 alone and GitHub CI passed at `c5bdb9b`. Startup contention is a hypothesis, not a proven cause. The default five-second deadline includes importing and registering the extension. The paused-reclaimer case also starts a mutation deadline before spawning a competitor and waiting for its reply. `dispose` suppresses exit timeouts.

**Required behavior.** Separate bounded startup, IPC, mutation and cleanup waits. Start required peers before timing a contested mutation, or otherwise ensure intentional barriers do not consume an unrelated result deadline. Follow [the host-load rule](../harness/testing.md) and the bounded-wait guidance in `.pi/extensions/subagent/test/helpers.ts`. Report the failed phase, child stderr and available exit code or signal. Detect premature exit promptly; surface cleanup failures without hiding the original error. Reap only children created by the test. Do not weaken exclusion, mode, event or real `SIGKILL` assertions, reduce suite concurrency, silently retry failures, or replace barriers with sleeps.

- **Boundary / acceptance:** Exercise delayed but successful readiness, exit before readiness, a child that never becomes ready and failed cleanup. Use controlled barriers or short injected test deadlines for failure cases. Assert bounded failure with useful diagnostics and no surviving child. Run the paused-reclaimer scenario with both peers under load and confirm its normal mutation and retry assertions still run.
- **Verify:** Run `node --test --test-concurrency=8 .pi/extensions/subagent/test/todos-tool.test.ts` and then `node tools/quality-gate.mjs --stage final_gate` from the repository root. Record host load, exit status, test counts and failures. Require a full run at concurrency eight that executes the changed tests and passes without readiness or mutation timeouts. An isolated pass, cached result alone or remote CI pass is insufficient. If a timeout recurs, capture the failing phase and run the file alone for comparison; the failed gate remains a failure.

## Constraints, interfaces and assumptions

- **Review scope:** Keep the existing todo format, token-bearing lock compatibility, `orchestrator:todo-changed` event, in-memory checkpoint API, installer flags and test-only failpoint. No new public interfaces or installer dependencies. Tests are offline and never use the real home, todo store or worktree as fixtures.
- **Compatibility assumptions:** Preserve normal umask-based creation for new files; R2 concerns replacements, not a new default for all todos. Keep instruction symlinks write-through even when only their final referent is missing. Creating a parent directory during a real install is allowed; publishing an empty target is not.
- **Non-goals:** No process-supervisor changes, checkpoint persistence, todo schema migration, multi-skill rollback, general ACL/ownership migration or protection against arbitrary external path swaps during installation. No tickets, implementation, merge or issue closure as part of this document.

## Verification and open risks

For R1–R5, demonstrate the regression against `29a4ca3` before fixing it, then run each focused command above. R6 may already pass on that revision; require evidence of actual signal death, not a manufactured failure. For R7–R9, use `c5bdb9b` as the regression baseline. For R10 preserve the observed failure record; do not require a timing-dependent failure on every host. After integration run `node tools/quality-gate.mjs --stage final_gate` and `node tools/branch-base.mjs` from the repository root.

**Follow-up assumptions and risks.** R7 assumes one Linux host, a shared local filesystem and shared PID visibility; it does not promise distributed locking or solve cross-PID-namespace liveness. The coordination primitive and the namespace-capable verification runner remain to be chosen. R8 assumes cooperating writers and GC; arbitrary external path replacement is not a supported concurrency protocol. R9 adds no new missing-file policy. R10 concerns test deadlines only, not production timeouts. A passing run demonstrates the tested load, not a guarantee against arbitrary host starvation.

The cross-process coordination primitive is an implementation choice; it must meet R1's crash and exclusion checks. POSIX mode and signal assertions require a POSIX runner and do not establish Windows behavior. A hard kill can leave an ignored stage on disk; R2 still limits its permissions. A long sequence of unchanged turns can grow the number of aliases for a retained checkpoint even though the ring remains capped at 20.
