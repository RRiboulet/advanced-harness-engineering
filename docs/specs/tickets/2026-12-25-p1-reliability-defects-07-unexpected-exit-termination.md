---
id: "p1rel-07"
status: done
blocked-by: []
---

# p1rel-07: Verify unexpected-exit cleanup without waiting for orphan collection

**Parent:** [P1 reliability defects — R5 clarification](../2026-12-25-p1-reliability-defects.md#r5-test-clarification--unexpected-exit-and-delayed-reaping-2026-12-30)
**Requirements:** R5.1, R5.2
**Blocked by:** None
**Status:** done

## Scope

Follow up [completed descendant cleanup](2026-12-25-p1-reliability-defects-05-descendant-cleanup.md). In `.pi/extensions/subagent/test/rpc/rpc-supervisor.test.ts`, distinguish termination from PID disappearance in the inherited-stdio and signal-resistant unexpected-exit tests. Keep the bounded check test-local. The hardening suite's PID-existence check alone cannot distinguish a zombie.

## Exclusions

No production, signal-target, timeout, dependency, heartbeat or CI changes. Do not replace real workers with mocks, remove negative controls or alter Windows process-group skips.

## Acceptance criteria

- [x] R5.1: Require a valid positive fixture PID. Accept signal-0 `ESRCH` on POSIX. Only on Linux, after successful signal 0, also accept a matching valid `/proc/<pid>/stat` state `Z`. Parse after the final command delimiter, including names with spaces and parentheses.
- [x] R5.1: Cover running, sleeping, stopped, mismatched PID, malformed data, denied access, invalid PID and unavailable procfs. None proves termination. If stat disappears, require a fresh `ESRCH`. Non-Linux POSIX never accepts a synthetic zombie record.
- [x] R5.2: A real live sleeper fails the predicate. Both default-spawn scenarios pass within existing budgets. Preserve worker closure and unexpected exit code 1, inherited stdio and the escalation fixture's resistance to SIGTERM.
- [x] R5.2: At deadline, fail with PID and last observation for live or uncertain state. Clean up owned fixtures on every path. Preserve unrelated-sleeper and injected-spawn isolation checks.

## Validation

First demonstrate that the previous PID-only check rejects a confirmed zombie. Add deterministic probe cases and the live negative control; verify both real-worker suites from the repository root:

```sh
node --test .pi/extensions/subagent/test/rpc/rpc-supervisor.test.ts
node --test .pi/extensions/subagent/test/rpc/rpc-supervisor-hardening.test.ts
```

Record failures and counts. Stop for separate investigation if a live descendant survives. The controlled Linux replay is [p1rel-08](2026-12-25-p1-reliability-defects-08-delayed-reaping-proof.md).

## Evidence

- **Revision:** `58c0743ca6cb97612d4f0361481a79f99ba2ec07` plus bounded test-local changes in `.pi/extensions/subagent/test/rpc/rpc-supervisor.test.ts`; pre-existing dirty spec and untracked `p1rel-08` ticket preserved. No production, signal, timeout, dependency, heartbeat, CI, or hardening-suite edits.
- **Correction to previous candidate:** `git diff -U15` showed the `handle.cancel() escalates SIGKILL...` test near original line 721 had been mistaken for the target and changed to `waitForTermination`, while the intended `unexpected child exit cleans up detached grandchildren via SIGTERM and SIGKILL escalation` test near original line 796 still used the PID-only `ESRCH` poll. Restored the cancel hunk exactly to its HEAD `waitFor`/`ESRCH` block. The unintended-exit escalation test now calls `waitForTermination(grandchildPid, 3_000)` within its existing budget; the inherited-stdio test keeps its corrected 2,000ms total deadline and observes worker closure plus `onUnexpectedExit` code 1.
- **Deterministic red (parser):** Added malformed-record cases including `"4242 (fixture) Z 1 4242"`, trailing nonnumeric garbage, wrong field counts and nonnumeric tail fields, plus signed tail values. Before the parser fix, `node --test --test-name-pattern="termination probe accepts only" .pi/extensions/subagent/test/rpc/rpc-supervisor.test.ts` -> exit 1, tests 1, pass 0, fail 1: malformed `"4242 (fixture) Z 1 4242 garbage"` returned `zombie` instead of `unknown`. The parser now requires the complete 52-field modern Linux stat record (50 fields after the command delimiter), a known state and a signed-numeric tail; malformed or trailing-garbage records fail closed as `unknown`.
- **Green probe tests:** `node --test --test-name-pattern="termination probe" .pi/extensions/subagent/test/rpc/rpc-supervisor.test.ts` -> exit 0, tests 3, pass 3, fail 0 (1676.28ms). Covers absent/ESRCH, denied signal/stat, disappearing record re-confirmed by ESRCH, non-Linux POSIX, Windows, all non-zombie states, spaces/parentheses in command names, signed numeric tail (`-1`, `+42`), mismatched PID, truncated/extra/trailing-garbage records, and the real live-sleeper negative control reporting PID plus last observation at deadline.
- **Test-name verification:** `node --test --test-name-pattern="handle\.cancel\(\) escalates SIGKILL|unexpected child exit cleans up detached grandchildren|unexpected child exit kills detached grandchild" .pi/extensions/subagent/test/rpc/rpc-supervisor.test.ts` -> exit 0, tests 3, pass 3, fail 0 (3298.22ms). Confirms the restored cancel path, the corrected escalation test and the inherited-stdio case.
- **Green A after final edits:** `node --test .pi/extensions/subagent/test/rpc/rpc-supervisor.test.ts` -> exit 0, tests 17, pass 17, fail 0 (6724.66ms). Owned fixtures are cleaned up on every path; unrelated-sleeper and injected-spawn isolation checks remain intact.
- **Green B after final edits:** `node --test .pi/extensions/subagent/test/rpc/rpc-supervisor-hardening.test.ts` -> exit 0, tests 14, pass 14, fail 0 (3697.00ms).
- **Diff check:** `git status --short` shows only `.pi/extensions/subagent/test/rpc/rpc-supervisor.test.ts` and this `p1rel-07` ticket beyond the pre-existing dirty spec and untracked `p1rel-08` ticket; cancel hunk is identical to HEAD. No production files, commits, pushes, other tickets, or full quality gate.
- **Not run:** the Linux child-subreaper delayed-reaping demonstration is `p1rel-08`, intentionally left for a separate worker; no legacy `/tmp/rpc-subreaper.py` probe was used as candidate proof.
