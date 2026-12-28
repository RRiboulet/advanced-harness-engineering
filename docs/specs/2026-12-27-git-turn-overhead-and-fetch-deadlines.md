# Reduce per-turn Git overhead and bound web fetch latency

## Objective and scope

Two independently shippable changes: [#25](https://github.com/RRiboulet/advanced-harness-engineering/issues/25) should do less Git work per turn without missing state changes. [#26](https://github.com/RRiboulet/advanced-harness-engineering/issues/26) should make the configured timeout bound one `web_fetch` call, not each provider attempt. Neither change depends on the other.

## Current behavior

Source inspection, not measured performance:

- `.pi/extensions/git-checkpoint.ts` runs four sequential `rev-parse` probes (work tree, HEAD, HEAD tree, index path), then `add -A` and `write-tree` against a temporary index. A new snapshot adds `commit-tree`. The HEAD tree output is unused, **but its failure maps to `no-head`**. Simply deleting that check could change behavior. `.pi/extensions/orchestrator/delegation-runtime.ts` also inspects repository identity and changes for review evidence. Similar commands at different times need not observe the same state.
- `.pi/extensions/web-search.ts` creates a fresh `requestSignal` for each `fetchPage` call. Auto mode checks caller cancellation but not budget exhaustion before fallback. Two slow attempts can therefore consume nearly two timeout intervals. Destination DNS lookups do not receive the signal, so sharing a timer alone does not bound the wait.

## Requirements and acceptance

Verification labels refer to the commands and observations below. Capture the baseline **before** changing each path.

### #25 — Git operations

1. **R1 — Identify the cost.** Profile complete turns with checkpointing and review hooks enabled. Separate Git subprocess counts and elapsed time by command and owner; identify which probes can share an observation and why. **Accept:** a reproducible baseline for each fixture in G-profile, including any paths that did not run. **Boundary:** extension hooks with real Git; verify G-profile.
2. **R2 — Reduce measured work.** On an ordinary successful capture, launch at least one fewer Git process than baseline, without moving equivalent work to another hook or increasing total per-turn launches. Report the latency delta even if neutral or negative; investigate regressions before claiming a speedup. **Accept:** paired G-profile results demonstrate the reduction and a deterministic subprocess-count regression test covers the optimized path. **Boundary:** capture and full turn; verify G-test and G-profile.
3. **R3 — Preserve repository semantics.** Keep clean baselines, duplicate-turn restore targets, staged/unstaged and untracked content, same-size edits, and linked worktree index selection correct. Capture must leave the real index, files and refs unchanged. Reobserve HEAD and edits after mutations; never reuse stale review evidence. **Accept:** compare tree IDs, parents for new snapshots, restore contents, index bytes and review decisions against baseline. Outside Git, unborn HEAD, unresolved HEAD tree and failed shadow writes retain their status, notification and cleanup behavior. **Boundary:** temporary repos plus injected Git failures; verify G-test and G-profile, including a branch switch and edits between observations.

### #26 — HTTP deadline

4. **R4 — One budget.** Start one monotonic deadline before initial destination lookup. Charge DNS, redirects, connection, headers, body reads and any fallback to it. Stop waiting on expiry, including for non-abortable lookup; ignore late completions and never start I/O from them. **Accept:** with a synthetic 100 ms budget, failure at 70 ms leaves at most 30 ms for direct fetch. A stalled first attempt ends at 100 ms with no fallback. A stalled redirect lookup or body cannot extend the deadline. **Boundary:** registered tool with controlled clock, DNS and transport; verify W-test and W-time.
5. **R5 — Preserve routing and errors.** Only auto may retry, once against the original URL after an eligible failure with time remaining. Keep direct-only precedence, explicit provider selection, destination checks on every hop and existing preview limits. **Accept:** early Jina failure then timely direct success returns the normal page; two early failures surface the direct error. Invalid configuration sends no request. Blocked destinations never receive requests. Expiry surfaces a timeout, not a second provider error. **Boundary:** provider matrix and redirect fixtures; verify W-test and W-time.
6. **R6 — Cancellation wins over retry.** Honor caller cancellation before dispatch, during lookup, between attempts and during fallback or streaming. Preserve the first terminal reason. Abort active transport, initiate unread-body cancellation, release readers and detach per-call listeners without waiting indefinitely for cleanup. **Accept:** one settlement, no further attempts or late success, no unhandled rejection even if lookup finishes late or cleanup fails. **Boundary:** instrumented resolver, signals and streams; verify W-test and W-time.

## Interfaces, constraints and non-goals

No new arguments, persistent caches, checkpoint formats, reviewer permissions or telemetry services. Keep `WEB_FETCH_TIMEOUT_MS ?? FETCH_TIMEOUT_MS` and existing positive-integer parsing with a 30,000 ms default. Document the shared budget in the web tool documentation. This supersedes only the per-attempt timeout language for `web_fetch` in [the earlier web spec](2026-12-20-brave-web-tool-fixes.md). No Brave `web_search` changes, new providers, retry loops, fixed time split, weaker destination filtering or changes to restore policy.

## Verification plan

- **G-test:** `node --test .pi/extensions/subagent/test/git-checkpoint.test.ts .pi/extensions/subagent/test/orchestrator-delegation.test.ts`
- **G-profile (manual):** use identical disposable small and large repositories (proposed: 100 and 10,000 tracked files). Run clean initial, unchanged duplicate and mixed dirty turns. Reset fixtures between samples, warm up once, then alternate baseline and candidate for 20 paired samples per case. Trace launches at Git invocation boundaries and wall time around the turn hooks. Record revisions, fixture setup, exact invocation, Git/Node versions, host load, counts, median and p95 milliseconds, and failures. Compare like states, not commit timestamps. Do not gate CI on host timing.
- **W-test:** `node --test .pi/extensions/subagent/test/web-search.test.ts`
- **W-time (offline):** drive the registered tool with stubbed DNS, transport and streams. Log monotonic start, attempt times, abort, settlement and outcome for R4–R6 before and after. Advance a controlled clock across the deadline and drain late callbacks. Include a real-timer smoke case with a recorded scheduling tolerance smaller than the extra interval being detected. No live provider or credentials required.
- **Both issues:** record actual commands, results, root causes, remaining limitations and any failed runs. Before closing each issue run `node tools/branch-base.mjs` and `node tools/quality-gate.mjs --stage final_gate` per [testing guidance](../harness/testing.md). A timeout is not a pass.

## Assumptions and open risks

The issues specify neither a latency target nor a fallback allocation. The proposed minimum is one fewer process, not a promised percentage speedup; profiling decides which probes to combine. The first provider may use the entire budget. A deadline bounds waiting, not OS resolver lifetime or synchronous event-loop stalls. Report scheduling noise separately from budget renewal. No product decision blocks either change.
