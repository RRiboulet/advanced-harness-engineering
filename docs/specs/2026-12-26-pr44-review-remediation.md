# Remediate the five PR #44 review findings

[PR #44](https://github.com/RRiboulet/advanced-harness-engineering/pull/44) · `fix/p1-reliability-defects` at `29a4ca3` · reviewed against `dev` at `d7efc42`.

## Objective and scope

Prevent concurrent todo writers from losing updates, keep private todos private, replace only the intended instruction file, and make each clean turn recoverable by fork. Cover all five findings and the missing real writer-crash test. This supplements [the P1 reliability spec](2026-12-25-p1-reliability-defects.md), specifically its R1, R3, R4 and R6. Requirement numbers below are local to this review.

The current behavior below comes from source inspection at `29a4ca3`, not local reproductions. Green CI on that revision did not exercise these cases. R1–R5 specify fixes; R6 is a verification gap, not a claim that the current rename loses data.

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

## Constraints, interfaces and assumptions

- **Review scope:** Keep the existing todo format, token-bearing lock compatibility, `orchestrator:todo-changed` event, in-memory checkpoint API, installer flags and test-only failpoint. No new public interfaces or installer dependencies. Tests are offline and never use the real home, todo store or worktree as fixtures.
- **Compatibility assumptions:** Preserve normal umask-based creation for new files; R2 concerns replacements, not a new default for all todos. Keep instruction symlinks write-through even when only their final referent is missing. Creating a parent directory during a real install is allowed; publishing an empty target is not.
- **Non-goals:** No process-supervisor changes, checkpoint persistence, todo schema migration, multi-skill rollback, general ACL/ownership migration or protection against arbitrary external path swaps during installation. No tickets, implementation, merge or issue closure as part of this document.

## Verification and open risks

For R1–R5, demonstrate the regression against `29a4ca3` before fixing it, then run each focused command above. R6 may already pass on that revision; require evidence of actual signal death, not a manufactured failure. After implementation run `node tools/quality-gate.mjs --stage final_gate` and `node tools/branch-base.mjs` from the repository root.

The cross-process coordination primitive is an implementation choice; it must meet R1's crash and exclusion checks. POSIX mode and signal assertions require a POSIX runner and do not establish Windows behavior. A hard kill can leave an ignored stage on disk; R2 still limits its permissions. A long sequence of unchanged turns can grow the number of aliases for a retained checkpoint even though the ring remains capped at 20.
