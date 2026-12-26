---
id: "pr44-10"
status: done
blocked-by: []
---

# pr44-10: Make todo child-process tests reliable under full-suite load

**Parent:** [Remediate PR #44 review findings](../2026-12-26-pr44-review-remediation.md)
**Requirements:** R10
**Blocked by:** None
**Status:** done

## What to build

Separate bounded startup, IPC, mutation and cleanup waits. Start peers before timing contested operations or otherwise keep intentional barriers out of unrelated result deadlines. Surface early exits and cleanup failures without hiding the original error. Follow [the host-load rule](../../harness/testing.md) and the bounded-wait guidance in `helpers.ts`.

## Scope

- `.pi/extensions/subagent/test/todos-tool.test.ts`: `TodoChild`, `spawnTodoChild` and paused mutation scenarios.
- `.pi/extensions/subagent/test/todos-child.ts`: controlled child lifecycle fixtures as needed. Use barriers or short injected deadlines to test failure paths.

## Exclusions

No production timeout changes, weakened exclusion, permission, event or real `SIGKILL` assertions, reduced concurrency, silent retries or sleep-based synchronization. Only signal and reap fixture children.

## Acceptance criteria

- [x] A delayed but responsive child becomes ready successfully. Exit before readiness fails promptly. A never-ready child fails within a bounded wait. Failures identify the phase, stderr and available exit code or signal.
- [x] Force a cleanup failure and verify both that failure and the original error are visible. No fixture child survives the test.
- [x] Exercise the paused reclaimer under load without charging peer startup against the paused mutation. Preserve the refusal, release, successful retry and final-state assertions.
- [x] The full gate actually executes the changed tests at concurrency eight and passes without readiness or mutation timeouts. Isolated, cached-only or remote CI results do not suffice.

## Validation

Retain the `c5bdb9b` evidence: 12 local full-gate readiness timeouts, 33/33 standalone passes and green CI. Startup contention is a hypothesis; do not require a timing-dependent red run on every host. Record host load, exit status, counts and failures. From the repository root run in order:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/todos-tool.test.ts
node tools/quality-gate.mjs --stage final_gate
```

If a timeout recurs, capture the failing phase and run the file alone for comparison. An isolated pass does not erase the failed gate.

## Verification evidence

### Final integrated verification (2026-12-26, HEAD c5bdb9b + current changes)

Host load (`/proc/loadavg`): `0.33 0.95 1.76 1/487 3108488` at `2026-12-26T10:06:10Z` immediately before the full gate; `5.56 6.09 3.94 3/488 3142241` immediately after it. `ps` snapshots showed 223 process entries before the gate and 224 after, with no competing test runner; the heaviest non-self process was `pi` (2.6% CPU after) and `text-embeddings` (1.4% CPU after).

- `node tools/quality-gate.mjs --stage final_gate` (timeout 650): exit 0; all eight `final_gate` steps executed uncached (0 receipt hits). Exact steps and results: `syntax` pass; `validate-skills` pass (31 skills: 16 model-invoked, 15 user-invoked); `rule-table` pass (12 rule rows valid); `skills-index` pass (README matches 31 skills); `self-test` 58/58 tests passed; `pi-subagent-tests` at `--test-concurrency=8` tests 2129, pass 2129, fail 0, cancelled 0, skipped 0, todo 0, suites 13, duration 236736.37656 ms; `rule-table-tests` tests 49, pass 49, fail 0, cancelled 0, skipped 0, todo 0, duration 4350.419409 ms; `tools-tests` tests 129, pass 129, fail 0, cancelled 0, skipped 0, todo 0, duration 36615.281943 ms. No failures or skips. Inside the full `pi-subagent-tests` run the changed child-lifecycle tests passed: exit before readiness 9625.368371 ms, delayed responsive 8203.691595 ms, never-ready 7993.127866 ms, cleanup failure 8305.895884 ms, first fixture cleanup failure retaining peer reap 9498.356208 ms, delayed stale reclaim 13771.570354 ms, and paused reclaimer 3998.698403 ms. No readiness or mutation timeout occurred.
- `node tools/branch-base.mjs`: exit 0; `branch-base: correct` for `fix/p1-reliability-defects` descending from `origin/dev` (`d7efc42`) with 2 own commits.
- `git diff --check`: exit 0, no output.
- `git status --short`: exit 0; working tree matched the pre-verification set (7 modified files and 8 untracked files), with only this ticket's verification section updated after the run.
- Final ticket statuses: `pr44-01` through `pr44-10` all have `status: done`, `blocked-by: []`, and `**Status:** done` (including this ticket, `pr44-10`).

### Earlier run (2026-12-26, current working tree at c5bdb9b, pre-final-path/test changes)

Host load (`/proc/loadavg`): `0.84 0.89 0.97 2/508` before the focused run, `0.87 0.89 0.97 3/508` immediately before the focused run, `2.65 1.41 1.15 1/507` immediately before the full gate, and `3.45 5.63 3.32 6/504` after the gate. `ps` snapshots showed 227 processes after the gate with no competing test runner; the heaviest non-self process was `pi` at 2.4% CPU.

- `node --test --test-concurrency=8 .pi/extensions/subagent/test/todos-tool.test.ts`: exit 0; tests 48, pass 48, fail 0, cancelled 0, skipped 0, todo 0, duration 53358.797703 ms.
- `node tools/quality-gate.mjs --stage final_gate`: exit 0, all eight `final_gate` steps executed uncached (syntax, validate-skills, rule-table, skills-index, self-test, pi-subagent-tests, rule-table-tests, tools-tests). `pi-subagent-tests` ran at `--test-concurrency=8`: tests 2127, pass 2127, fail 0, cancelled 0, skipped 0, todo 0, duration 236771.773246 ms. The changed child-lifecycle tests passed inside that run: exit-before-readiness 9393.048428 ms, delayed responsive 8151.746602 ms, never-ready 8618.083615 ms, cleanup failure 8573.61649 ms, delayed stale reclaim 18158.764332 ms, and paused reclaimer 7954.275427 ms. No readiness or mutation timeout occurred. Supporting steps: self-test 57/57 passed, rule-table-tests 49 tests / 49 pass / 0 fail / 0 skipped, tools-tests 129 tests / 129 pass / 0 fail / 0 skipped. No failing diagnostics.
- `node tools/branch-base.mjs`: exit 0, `branch-base: correct` for `fix/p1-reliability-defects` from `origin/dev` (`d7efc42`) with 2 own commits.
- `git diff --check`: exit 0, no output.
- `git status --short`: exit 0, working tree matched the pre-verification set of modified and untracked files (only this ticket was updated).
