# Close the confirmed P1 reliability defects

Scope: the six open P1 defects confirmed on `dev` at `d7efc427cfe0af039b19dabb73924ad70f539bcb`. No other issue.

- [#12](https://github.com/RRiboulet/advanced-harness-engineering/issues/12) missing checkpoint baseline on a clean tree
- [#13](https://github.com/RRiboulet/advanced-harness-engineering/issues/13) silent automatic checkpoint failures
- [#14](https://github.com/RRiboulet/advanced-harness-engineering/issues/14) todo lock release is not owner-checked
- [#15](https://github.com/RRiboulet/advanced-harness-engineering/issues/15) todo writes are not atomic or durable
- [#18](https://github.com/RRiboulet/advanced-harness-engineering/issues/18) interrupt and max-turns leave descendant processes
- [#19](https://github.com/RRiboulet/advanced-harness-engineering/issues/19) skill install can drop the previous install

The four areas do not share code. A fix for one must not require a fix for another. This spec does not authorize closing the issues, a merge, or work on any other P1.

## Objective

Make a clean session recoverable, make automatic checkpoint failure visible, make a todo lock releasable only by its owner, make a todo file replace atomic, kill only the worker's own descendants when a run is interrupted, timed out, or abandoned, and make `scripts/install.sh` replace a skill or instruction file without a window where the previous copy is already gone.

## Current behavior

Observed on 2026-12-25 by reading the tree at `d7efc42` and by running `git add -A` in a temporary repository that contains an embedded `git init` with no commit. That add fails with `error: 'nested/' does not have a commit checked out`. No issue was closed and no production file was edited.

| ID | Observed | Why |
| --- | --- | --- |
| R1 | A clean `turn_start` and a manual `/checkpoint` on a clean tree create no ring entry. `/undo` then reports `No checkpoints available to restore.` Edits made after that clean start are not rolled back to the clean tree. The next dirty `turn_start` snapshots the tree after those edits. | `captureShadowSnapshot` returns `{ status: "clean" }` when `treeSha === headTreeSha` and does not build a `CheckpointEntry`. `turn_start` pushes only `status: "created"`. |
| R2 | A git or filesystem failure during automatic capture does not notify and does not reject the turn. The ring is unchanged, which is indistinguishable from success. | `turn_start` ends in `.catch(() => {})` and ignores every status except `created`. `not-git` and `no-head` are also silent, and that part is intentional. Manual `/checkpoint` already notifies `{ status: "error" }`. |
| R3 | The releaser always `unlink`s the lock path. A stale steal does the same after a confirm, with no second read. A dead process keeps the lock until `mtime` is 30 minutes old. A live pid older than that can be stolen. Non-interactive mode cannot reclaim even a dead owner's lock. | `acquireLock` records `pid`, `session`, and `created_at`, then returns a closure that unlinks the path and ignores errors. Age uses `mtime`, not pid liveness. `execute` accepts a signal and does not use it. |
| R4 | A crash during `writeTodoFile` can leave a truncated `*.md` as the authoritative file. `list` shows it as an open untitled todo. Two overlapping updates are safe only while the lock file still belongs to the writer that will release it. | `writeTodoFile` is `fs.writeFile` on the live path. No temp file, rename, or `fsync`. `parseFrontMatter` returns `status: "open"` when the leading JSON is missing or will not parse. `readOpenTodos` copies that fallback so the gate matches the list. |
| R5 | `cancel()` sends `SIGTERM` to the detached process group and `SIGKILL` after 500ms. `interrupt()` only sends `clear_queue` and `abort`. The max-turns path only sends `abort`. A grandchild that ignores abort stays up. An unrelated pid is not signaled by `cancel()`. | `closeAndTerminate` is not called from `interrupt()` or from the max-turns branch. `cleanupDetachedGroupOnExit` does signal the group when the child exits and terminate has not started. `spawnedDetached` is true only for `defaultSpawnRpc` on non-Windows. |
| R6 | `install_skill` deletes a skill this repo owns, then links or copies. A failed `cp` or `ln` after that delete leaves no skill. `update_instructions` renders a temp file, then `cat "$tmp" >"$file"`, which truncates the destination before the new bytes are durable. A second install of an already-correct link is a no-op. `--instructions` writes through a symlink. | There is no stage-and-swap. `scripts/test.sh` covers the happy path and the symlink write-through. It does not fail `cp`, `ln`, or the instruction replace. |

`todos.ts` is vendored. Its header already records one local patch: a successful mutation publishes `orchestrator:todo-changed`. The lock and write behavior above is the vendored behavior plus that patch. `scripts/install.sh` is owned here. Upstream `pi install` is not in this tree.

## Required behavior

Normative. A passing existing test does not cover a case it never ran. New tests must fail on `d7efc42` for the reasons in the table before the production change.

### R1 — A clean tree has one recoverable baseline (high)

If the shadow tree matches `HEAD` and the latest checkpoint does not already record that tree, create a checkpoint with `commit-tree` and push it, on both `turn_start` and manual `/checkpoint`. `/undo` and fork restore can then return the worktree to that clean tree. A later capture of the same clean tree is `{ status: "duplicate" }` and does not create another commit. A dirty tree still creates a checkpoint of that dirty tree, as it does now.

`not-git` and `no-head` still create nothing and stay silent on `turn_start`. The ring cap stays 20. The checkpoint is still only in the in-memory ring.

- **Boundary / acceptance:** In a temporary git repository, through `captureShadowSnapshot`, the extension `turn_start` handler, and `restoreSnapshot`: a clean repo with an empty ring records one checkpoint; a second clean capture is a duplicate; editing a tracked file and restoring that first checkpoint returns the clean bytes; a repo that was already dirty still restores the dirty baseline, not `HEAD`. Manual `/checkpoint` on a clean tree with an empty ring reports the saved checkpoint, not `Working tree is clean — no checkpoint created.`
- **Verify:** `.pi/extensions/subagent/test/git-checkpoint.test.ts`

### R2 — Automatic capture failure is reported and is not success (high)

`turn_start` must not swallow a capture failure. `{ status: "error" }` and a thrown filesystem error both notify `Checkpoint capture failed: ` plus the git or filesystem message, push nothing, and resolve so the turn continues. The same notify is used if manual `/checkpoint` throws before it can return a `CaptureResult`. `not-git`, `no-head`, `duplicate`, and a successful create stay on their current messages. Do not add a new event type.

- **Boundary / acceptance:** Emit `turn_start` in a repository whose worktree contains an embedded `git init` with no commit, so `git add -A` exits non-zero. The UI notify starts with `Checkpoint capture failed:`, the ring stays empty, and the handler fulfills. A capture function that throws is reported with the same prefix and also fulfills. A non-git directory still does not notify.
- **Verify:** `.pi/extensions/subagent/test/git-checkpoint.test.ts`

### R3 — Only the acquiring owner can release a todo lock (high)

Each acquisition writes a random `token` into the lock file before the lock is held. If that write fails, remove the new lock file and return an error. The releaser unlinks only when the file still contains that token. A missing file is a successful release. A different token is left in place.

A lock whose `pid` is alive cannot be stolen, at any age. A lock whose `pid` is dead (`ESRCH`) may be replaced immediately, including with no UI, but only if a read immediately before the unlink still shows the token that was judged dead. If the token changed, do not unlink. If pid liveness cannot be determined (`EPERM`) and the lock is younger than 30 minutes, refuse. If it is older and the caller is interactive, the existing confirm may steal, with the same immediate token re-check. Non-interactive `EPERM` still refuses.

`session_shutdown` and a normal process `exit` release tokens this process still holds, and no others. A hard kill has no hook; the next acquirer reclaims because the pid is dead. Cancellation that leaves `withTodoLock` still owner-releases in `finally`.

- **Boundary / acceptance:** Two sessions, one todo directory. Session A holds the lock; session B's release does not remove it; session B cannot acquire while A's pid is alive. After A's token is replaced on disk, A's releaser does not remove the replacement. A lock file whose pid is not running is acquired by B without a confirm, and B's token differs. A lock file rewritten after the dead-pid decision and before the unlink is not removed. A lock whose pid cannot be signaled (`EPERM`) and whose age is under 30 minutes is refused in both interactive and non-interactive mode. `session_shutdown` removes only the token this process wrote.
- **Verify:** `.pi/extensions/subagent/test/todos-tool.test.ts`

### R4 — A todo replace is atomic, and a torn file is not an open todo (high)

`writeTodoFile` writes a temporary file in the same directory, `fsync`s it, renames it over the live `*.md`, then `fsync`s the directory. A crash before the rename leaves the previous file byte-for-byte. The temporary name must not end in `.md`. A successful mutation still publishes `orchestrator:todo-changed` only after the rename.

A `*.md` file whose leading `{` is not a complete JSON object is not an open todo. `list` skips it. `get` returns an error and does not invent a title or `status: "open"`. `readOpenTodos` skips it too, so the gate does not report a todo the list hides. A file that does not start with `{` stays an open untitled todo. That is a hand-edited body, not a torn write. An unreadable file stays skipped.

- **Boundary / acceptance:** In a temporary todo directory, replace a file whose body is `kept`. Kill the writer after the temporary file exists and before rename: the live file is still `kept`, and `list` does not show the temporary name. A `*.md` file containing `{ "title": "torn"` is absent from `list` and from `readOpenTodos`, and `get` returns an error. A file whose entire contents are `notes only` is still listed as open and untitled. Two overlapping tool updates leave one complete file, either the previous bytes or one writer's full serialize, never a mix of the two.
- **Verify:** `.pi/extensions/subagent/test/todos-tool.test.ts` and the orchestrator test that covers `readOpenTodos`.

### R5 — Owned descendants die; unrelated processes and a living worker do not (high)

On non-Windows `defaultSpawnRpc`, the child is a process-group leader. Descendants that do not leave that group are owned. A pid outside that group is unrelated.

`cancel()` keeps the current group `SIGTERM` plus `SIGKILL` after `terminateGraceMs` (default 500ms). `interrupt()` still sends `clear_queue` and `abort` and must not kill the worker when abort succeeds and the worker stays alive. After that abort is sent, signal every other member of the worker's process group, then `SIGKILL` those members if they are still alive after the grace. If abort does not settle within the grace, escalate to the same full-group termination as `cancel()` and settle the run as failed. The max-turns path must do that escalation when the child is still alive after the abort grace, not only send `abort`. If the child exits on its own and terminate has not started, the existing group cleanup must still terminate the owned grandchild. See the R5 test clarification below for the distinction between termination and OS reaping.

An injected `spawnRpc` is not a process group. It keeps today's direct `child.kill`. Do not claim group cleanup for it.

- **Boundary / acceptance:** With `defaultSpawnRpc` and a fixture that forks a sleeper grandchild: `cancel()` leaves the grandchild dead and an unrelated sleeper alive. `interrupt()` after a successful abort leaves the worker pid alive, the grandchild dead, and the unrelated sleeper alive. `interrupt()` whose abort does not settle within the grace leaves the worker dead. A max-turns run whose child ignores abort leaves the worker and grandchild dead after the grace and settles with `maxTurnsExceeded`. A child that exits while its grandchild is alive leaves that grandchild dead. A fake `spawnRpc` test does not satisfy these process-group cases.
- **Verify:** `.pi/extensions/subagent/test/rpc-supervisor-hardening.test.ts`

#### R5 test clarification — unexpected exit and delayed reaping (2026-12-30)

**Objective and scope.** Proposed test-only correction for [Wave 5](2026-12-29-wave-5-native-engineering-workflows.md) verification ([roadmap](../../ROADMAP.md)). Prove that the owned grandchild cannot continue running after unexpected worker exit, independently of when the OS removes its PID. Preserve the real detached spawn, inherited stdio, exit notification, escalation and unrelated-process protections. No production, signal, dependency, timeout, CI retry or heartbeat changes. This is a plan, not implementation evidence.

**Current behavior at `58c0743`.** In `test/rpc/rpc-supervisor.test.ts` under `.pi/extensions/subagent`, the inherited-stdio case waits for `!worker.alive` and exit code 1, then probes the PID once (lines 905–915). The adjacent escalation case polls for `ESRCH` (796–804). Both assume a terminated orphan has already been collected. The hardening suite's `isPidAlive` also reports an extant PID, not execution state; do not invert it to prove termination. The inherited-stdio assertion failed on both attempts of [CI run 52791218825](https://github.com/RRiboulet/advanced-harness-engineering/actions/runs/52791218825).

**Evidence vs assumption.** A Linux probe with real `startRpcWorker` and a temporary child subreaper reproduced the assertion 8/8 times with delayed collection: signal 0 succeeded but all eight descendants were zombies (`Z`). With prompt or normal collection, 80/80 were absent. This proves a failure mechanism, not the state of either CI PID. A live survivor would be a different defect.

**Proposed interface and data.** Keep a bounded, test-local termination check for a validated positive fixture PID. Use transient observations only: absent, zombie, still present, or unknown. Only the first two prove termination. No public API or persisted data. Reuse an existing helper only if it preserves those distinctions. Prefer this over waiting longer for `ESRCH`: the supervisor does not control orphan collection.

1. **R5.1 — Classify termination without false passes.** At the probe boundary, accept signal-0 `ESRCH` on POSIX or, after a successful probe on Linux, a valid matching `/proc/<pid>/stat` record with state `Z`. Parse after the final command delimiter, including names with spaces or parentheses. Running, sleeping and stopped processes must not pass. Invalid PIDs, malformed records, permission errors and missing procfs are not proof. If the record disappears, confirm `ESRCH` before accepting absence. Non-Linux POSIX requires `ESRCH`; retain the Windows skip for process-group tests. **Verify A:** deterministic state/error cases, including a disappearing record, and a real live sleeper that cannot satisfy the check while alive.
2. **R5.2 — Preserve both integration contracts.** At the real worker boundary, use the check in both unexpected-exit cases within their existing time budgets. The inherited-stdio case must still observe worker closure and `onUnexpectedExit` code 1; the escalation fixture must still exercise its signal-resistant descendant. A live or unverified PID at the deadline fails with PID and last observation. Always clean up owned fixtures. **Verify A and B:** both cases pass, and the live negative control fails the termination predicate. Keep custom-spawn signal isolation and unrelated-sleeper assertions intact.
3. **R5.3 — Demonstrate the timing distinction.** At the Linux process-group boundary, repeat the inherited-stdio scenario under a temporary child subreaper. Withhold collection until after the assertion, record group membership, signal-0 outcome and process state, then collect all adopted children even on failure. **Manual verification:** show the old assertion fails on a confirmed `Z`, the corrected check succeeds before collection, and prompt collection still passes. No zombie observed means the delayed case is unverified, not green. Do not require a privileged or external fixture in routine CI.

**Verification commands** (repository root; A includes the new probe cases, B checks adjacent guarantees):

```sh
# A
node --test .pi/extensions/subagent/test/rpc/rpc-supervisor.test.ts
# B
node --test .pi/extensions/subagent/test/rpc/rpc-supervisor-hardening.test.ts
```

For the implementation candidate, also verify `node tools/branch-base.mjs`, `node tools/quality-gate.mjs --stage final_gate --no-cache`, and `node --test tools/bench/supplemental/supplemental.test.mjs` separately. Require concurrency review and green CI on that revision before merge.

**Open risks.** PID reuse or restricted procfs can obscure identity or state. Do not broaden signal targets or interpret uncertainty as success. If a surviving live descendant is observed, stop and investigate supervisor ownership and escalation separately; do not relax the test.

### R6 — Install replaces a skill or instruction file without dropping the previous one (high)

`install_skill` must not remove the live target until the replacement is complete in a sibling temporary path. Copy mode stages with `cp -R`, writes the copy marker on the stage, then swaps: rename the live target aside, rename the stage into place, remove the aside copy. Link mode creates the new symlink under a temporary name in the same directory, then renames it into place. If the swap fails, the previous target is restored to its original name and the command exits non-zero. A re-run of an already-correct link still prints `unchanged` and does not replace it. `--copy` refresh still drops stale files inside the skill, but only after the swap. A foreign entry is still refused without `--force`, and `--force` still backs it up before replacing it.

`update_instructions` still writes through a symlink. Resolve the real file, write the temp file in that file's directory, preserve the real file's permission bits, `fsync`, and rename over the real file. Do not `cat` onto the destination. A failed replace leaves the previous bytes and mode. Unbalanced or repeated markers still refuse before any replace. CRLF files stay CRLF. `--dry-run` still writes nothing.

Per skill and per instruction file, failure leaves that target unchanged. An earlier skill in the same run that already swapped is not rolled back. That is a completed install, not a torn one.

`AGENT_SKILLS_FAILPOINT`, when set, stops at `before-swap` or `instructions-replace` after the stage exists and before the live path is replaced, then exits non-zero. Unset, it changes nothing. It is not a documented user flag and must not appear in help text.

- **Boundary / acceptance:** In a throwaway `HOME`, as `scripts/test.sh` already does: a `--copy` refresh whose `cp` fails leaves the previous `SKILL.md` bytes in place and exits non-zero. `AGENT_SKILLS_FAILPOINT=before-swap` on a link refresh does the same for the existing symlink. `AGENT_SKILLS_FAILPOINT=instructions-replace` leaves the previous instruction bytes and mode. A successful re-run of a correct link is still a no-op. `--instructions` on a symlink still updates the target file, not a replacement of the symlink. The existing foreign-entry, `--force` backup, unbalanced-marker, and CRLF cases still pass.
- **Verify:** `bash scripts/test.sh`

## Non-goals

- Do not start #21, #22, #23, #24, #28, #31, #32, #34, #37, or #39.
- Do not close these six issues in this spec. Do not merge.
- Do not make upstream `pi install` transactional. It is not in this repository.
- Do not persist the checkpoint ring across process restarts. Do not change `restoreSnapshot`'s result shape, the outside-repo refusal, or the accepted untracked-`mv` residual.
- Do not abort a user turn because capture failed. Do not notify for `not-git` or `no-head`.
- Do not treat a hand-edited todo file that does not start with `{` as corrupt.
- Do not kill a worker that accepted `abort` and stayed alive. Do not signal a pid outside the worker process group. Do not add Windows job objects. Do not make an injected `spawnRpc` detached.
- Do not roll back an earlier skill after a later skill in the same run has swapped. Do not add a user-facing install flag.

## Constraints

- Tests stay offline. Checkpoint tests use a temporary git repository and the real capture and restore functions. Todo tests use a temporary directory, not this checkout's `.pi/todos`. Process tests use local sleepers and must not signal a pid they did not spawn. Install tests use the throwaway `HOME` in `scripts/test.sh` and must not touch the real home directory.
- `todos.ts` stays vendored. Record the lock token and the atomic replace as local patch `(2)` in its header. Do not import it into a new module.
- `readOpenTodos` and the todo list must agree on incomplete JSON and on a file that does not start with `{`.
- `install.sh` stays a bash script with no new dependency. Existing flags and exit behavior stay. `--dry-run` writes nothing, including under a failpoint.
- Checkpoint ids, the ring cap, and `RestoreResult` stay as they are. `terminateGraceMs` stays the grace for both `SIGTERM` and the interrupt descendant escalation.

## Interface and data decisions

- A clean baseline is a normal `CheckpointEntry` created with `commit-tree`, not a new status and not a raw `HEAD` sha stored without a commit. `restoreSnapshot` already restores by sha.
- The automatic diagnostic is the existing `ctx.ui.notify(..., "error")` string. The prefix `Checkpoint capture failed: ` is the contract. No new orchestration event.
- `LockInfo` gains `token`. Old lock files without a token are not owned by this process. Treat them as reclaimable only when the pid is dead, or when the interactive stale confirm already applies. Do not invent a token for them.
- The todo temp file is a sibling of the live file. Its name does not end in `.md`. The lock temp write uses the handle opened with `"wx"` and must be complete before acquire returns the releaser.
- Descendant signaling on interrupt uses the worker pid as the process-group id and skips that pid. Full-group termination stays `closeAndTerminate`.
- Instruction replace follows the symlink and renames over the real file. That preserves today's write-through. Renaming the symlink path itself is wrong.
- `AGENT_SKILLS_FAILPOINT` is a test seam with two values, `before-swap` and `instructions-replace`. Any other value is an error. Unset means production behavior.

## Failure cases

- A clean `turn_start` followed by an edit must not leave `/undo` with an empty ring. A second clean `turn_start` must not append a second identical baseline.
- An embedded repository that makes `git add -A` fail must not look like a successful capture. A non-git directory must not start notifying.
- Session A's releaser must not remove session B's lock. A dead-pid reclaim must not remove a lock that was recreated after the liveness check.
- A todo temp file must not appear in `list`. A truncated `{` file must not appear as open in the list or in `readOpenTodos`. A body-only file must still appear.
- `interrupt()` must not kill the worker when abort succeeds. It must not leave the grandchild alive. It must not kill the unrelated sleeper. Max-turns must not stop at a single `abort` when the child ignores it.
- A failed `cp` or a `before-swap` failpoint must not leave the skill path missing. A failed instruction replace must not leave an empty or partial `AGENTS.md`. `--dry-run` must not create the stage.

## Acceptance criteria

- [ ] **R1:** A clean temporary repo records one baseline, a second clean capture is a duplicate, and restore after an edit returns the clean file bytes. A dirty baseline still restores the dirty bytes. Manual `/checkpoint` on a clean empty ring reports the saved checkpoint.
- [ ] **R2:** `turn_start` on the embedded-repo fault notifies `Checkpoint capture failed:`, pushes nothing, and fulfills. A throwing capture does the same. A non-git directory does not notify.
- [ ] **R3:** A non-owner release and a live-pid acquire do not remove or replace the owner's lock. A dead-pid lock is acquired without a confirm. A token that changes before the stale unlink is not removed. An `EPERM` lock younger than 30 minutes is refused. `session_shutdown` releases only this process's tokens.
- [ ] **R4:** A crash before rename leaves the previous todo bytes. A torn `{` file is absent from `list` and `readOpenTodos`, and `get` errors. A file that does not start with `{` is still open and untitled. Overlapping updates do not interleave bytes.
- [ ] **R5:** On a real detached spawn, cancel, interrupt, max-turns, and child exit terminate the owned grandchild. For unexpected exit, apply R5.1–R5.3 above. Interrupt after a successful abort leaves the worker alive. An unrelated sleeper stays alive in every case. A fake spawner is not the evidence for these cases.
- [ ] **R6:** A failed copy, a `before-swap` failpoint, and an `instructions-replace` failpoint leave the previous bytes in place and exit non-zero. A correct link re-run stays `unchanged`. Symlink instruction write-through, foreign-entry refusal, `--force` backup, unbalanced markers, and CRLF still pass under `bash scripts/test.sh`.
- [ ] **Docs:** The `todos.ts` header records local patch `(2)`. The `readOpenTodos` comment no longer says a torn leading `{` is an open todo; it matches R4. `docs/harness/extensions.md` states that a clean tree records one in-memory baseline and that automatic capture failure notifies instead of succeeding silently.

## Verification

New tests must fail on `d7efc42` for the reasons in Current behavior before the production change. Then, from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/git-checkpoint.test.ts
node --test --test-concurrency=8 .pi/extensions/subagent/test/todos-tool.test.ts
node --test --test-concurrency=8 .pi/extensions/subagent/test/rpc-supervisor-hardening.test.ts
bash scripts/test.sh
```

Record the focused results separately. Do not attribute an unrelated failure to this change. `node tools/quality-gate.mjs --stage final_gate` is the full gate after the focused tests pass. `node tools/branch-base.mjs` remains the branch check before any later push. This spec does not require a push.

## Open risks

- The checkpoint ring still dies with the process. A crash after a clean baseline is recorded but before the user runs `/undo` loses that baseline. Persisting the ring is out of scope.
- `commit-tree` on a clean tree creates an unreachable commit, same as a dirty checkpoint. It is not on a branch. A later `git gc` can collect it after the process exits.
- A pid reused by an unrelated process can make a dead owner's lock look alive. The token still stops this process from releasing it. The next real owner must wait until that pid exits or the interactive stale path applies. Stealing a live pid is not allowed.
- `fsync` of the todo file and directory does not cover a disk that ignores flush. A torn file from that case is skipped, not shown as open.
- Interrupt can reap only descendants that remain in the worker's process group. A grandchild that called `setsid` is not owned. Killing it would require tracking every tool pid. This spec does not do that.
- An injected `spawnRpc`, and Windows, still signal at most the direct child. Group cleanup is the non-Windows default spawn only.
- A later skill in one `install.sh` run can be new while an earlier skill is also new and a failed skill is old. That mixed set is accepted. The torn state this spec forbids is a missing or half-written target.
- `AGENT_SKILLS_FAILPOINT` left set in the environment will fail a real install. The test must set it only on the child command.
