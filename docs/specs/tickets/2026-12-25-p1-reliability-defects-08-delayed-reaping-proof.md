---
id: "p1rel-08"
status: done
blocked-by: ["p1rel-07"]
---

# p1rel-08: Prove the corrected assertion before Linux collects the orphan

**Parent:** [P1 reliability defects — R5 clarification](../2026-12-25-p1-reliability-defects.md#r5-test-clarification--unexpected-exit-and-delayed-reaping-2026-12-30)
**Requirements:** R5.3
**Blocked by:** p1rel-07
**Status:** done (local verification; merge gates pending outside this ticket)

## Scope

Compare the original assertion at `58c0743` and the [p1rel-07](2026-12-25-p1-reliability-defects-07-unexpected-exit-termination.md) candidate using the real inherited-stdio test under an isolated temporary Linux child subreaper. Record the procedure, revisions, observations and results here. The candidate must contain the actual corrected assertion, not a copy of the proposed predicate.

## Exclusions

No repository runtime or test edits, privileged setup, permanent CI dependency, timeout increases, repeated CI runs to obtain a pass, or merge authorization.

## Acceptance criteria

- [x] Hold adopted descendants unreaped until after the assertion. Record leader and grandchild PID, group membership, signal-0 outcome, Linux state and assertion result before collection for each revision.
- [x] On a confirmed owned zombie with successful signal 0, the original assertion fails for PID presence and the candidate passes before collection. Prompt collection also passes on the candidate.
- [x] Drain every adopted child even on failure. Missing zombie evidence or unavailable isolation is unverified, not green. A surviving live descendant blocks acceptance and requires separate diagnosis.
- [x] Record focused and full verification on the final candidate. Require concurrency review and green CI on that revision before merge; report unavailable checks separately.

## Validation

Run this focused command under each temporary subreaper mode above. Release delayed collection only after capturing the assertion outcome; bound the harness and guarantee cleanup on error.

```sh
node --test --test-name-pattern="unexpected child exit kills detached grandchild" .pi/extensions/subagent/test/rpc/rpc-supervisor.test.ts
```

On the final candidate, repeat both p1rel-07 suites and run separately:

```sh
node tools/branch-base.mjs
node tools/quality-gate.mjs --stage final_gate --no-cache
node --test tools/bench/supplemental/supplemental.test.mjs
```

## Evidence

- **Revisions:** baseline `58c0743ca6cb97612d4f0361481a79f99ba2ec07` extracted with `git archive 58c0743 | tar -x` into a temporary directory with a `node_modules` symlink (test-file sha256 `9d3c1bb0a0eb6e41d3fc53875c233ff62a808fad1c77df96f65d885ed7949789`). Candidate is the same HEAD plus the p1rel-07 working-tree change in `.pi/extensions/subagent/test/rpc/rpc-supervisor.test.ts` (sha256 `54df46bce4fcc16ff430738781c64a1fad51a7ff401450ff27b08a8c95e63513`). p1rel-08 made no candidate test or tracked-code edits.
- **Harness procedure:** `/tmp/p1rel08-proof/harness.py` (bounded to 30s per run) enables `prctl(PR_SET_CHILD_SUBREAPER, 1)`, starts the real focused test command from the relevant worktree with a new session, samples `/proc/<pid>/stat` every 2ms for leader/grandchild identity, ppid, pgrp, session and Linux state, and records `kill(pid, 0)`. In `delay` mode it never calls `waitpid(-1)` until the node test process exits and pre-reap evidence is captured; it then kills any verified live adopted descendant and drains all adopted children with `waitpid(-1, WNOHANG)`. In `prompt` mode it reaps adopted children with `waitpid(-1, WNOHANG)` while the test runs. A `finally` path kills verified adopted live descendants and drains children on every path. The grandchild was identified by its command line and adoption as a direct child of the harness. Runs were sequential; one concurrent prompt invocation was discarded because the global `/proc` sampler matched a sibling harness fixture, not because of a candidate result.
- **Delayed baseline red:** leader pid/pgrp/session `434965/434965/434965`, grandchild pid/pgrp/session `434973/434965/434965`, so the grandchild was in the leader's process group. Before reaping, adopted grandchild pid `434973` (ppid harness `434879`) had Linux state `Z` and signal 0 returned success. The old test assertion failed: exit 1, tests 1, pass 0, fail 1, `AssertionError [ERR_ASSERTION]: expected grandchild 434973 holding inherited stdio to be killed`. After capturing evidence, pid `434973` was reaped (status signal 15); post-reap signal 0 was `ESRCH` and `/proc/434973/stat` was `ENOENT`; no adopted child remained.
- **Delayed candidate green before collection:** leader `435202/435202/435202`, grandchild `435221/435202/435202`, in the leader's process group. Before reaping, adopted grandchild `435221` (ppid harness `435055`) had state `Z` and signal 0 success. The corrected test passed: exit 0, tests 1, pass 1, fail 0. Held zombie `435221` was then reaped (status signal 15); post-reap signal 0 `ESRCH`, `/proc` `ENOENT`, no adopted child remained.
- **Prompt control:** candidate leader `435433/435433/435433`, grandchild `435441/435433/435433`. Sampler saw `Z` at 1849.868ms and the prompt reaper collected pid `435441` (signal 15) at 1851.348ms before the node test process exited at 1931.926ms. Test exit 0, tests 1, pass 1, fail 0; post-reap signal 0 `ESRCH`, `/proc` `ENOENT`, no adopted child remained. No live descendant survived in any run.
- **Focused suites (current working tree):** `node --test .pi/extensions/subagent/test/rpc/rpc-supervisor.test.ts` -> exit 0, tests 17, pass 17, fail 0 (6726.17ms). `node --test .pi/extensions/subagent/test/rpc/rpc-supervisor-hardening.test.ts` -> exit 0, tests 14, pass 14, fail 0 (3779.85ms).
- **Full checks (separately):** `node tools/branch-base.mjs` -> exit 0 (`correct — feat/wave-5-native-workflows descends from origin/dev (f41b1a8) and carries 6 commits of its own`). `node tools/quality-gate.mjs --stage final_gate --no-cache` -> exit 0, 427s, steps 9/9 pass, 0 failed, 0 cached, 0 timeout; tests 3140 pass, 0 fail (reported `truncated=pi-subagent-tests`, `partial=none`). `node --test tools/bench/supplemental/supplemental.test.mjs` -> exit 0, tests 18, pass 18, fail 0 (22929.21ms).
- **Pending / not claimed:** concurrency review and remote CI on the final candidate are unavailable locally and remain merge gates outside this ticket. No commit, push, merge, timeout increase, or permanent CI dependency was made. Concise artifacts are in `/tmp/p1rel08-proof/` (harness, per-run JSON/stdout, logs, `proof.md`).
