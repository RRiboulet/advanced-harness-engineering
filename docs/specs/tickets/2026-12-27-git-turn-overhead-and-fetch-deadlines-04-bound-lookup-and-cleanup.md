---
id: "turn-fetch-04"
status: done
blocked-by: ["turn-fetch-03"]
---

# turn-fetch-04: Stop waiting on DNS and settle cancelled fetches once

**Parent:** [Reduce per-turn Git overhead and bound web fetch latency](../2026-12-27-git-turn-overhead-and-fetch-deadlines.md)
**Requirements:** R4 (lookup and redirects), R6
**Blocked by:** turn-fetch-03
**Status:** done

## Scope

Apply turn-fetch-03’s deadline and terminal reason to initial and redirect destination checks in `.pi/extensions/web-search.ts`. Exercise the registered tool with delayed resolver completions, transport aborts and instrumented stream cleanup.

## Exclusions

No requirement to stop the OS resolver itself. Do not bypass address validation, alter routing, add retries or change `web_search`.

## Acceptance criteria

- [x] Stall initial and redirect DNS independently. Each settles at the original deadline. Resolve or reject lookup late and observe no further I/O, retry, unhandled rejection or result change.
- [x] Cancel before dispatch, during DNS, between attempts, during direct fallback and while streaming. Race cancellation against timeout in both orders. The first terminal reason wins and the tool settles once.
- [x] Active transport aborts, unread-body cancellation starts, readers release and per-call listeners detach. Rejected or hanging cleanup cannot delay settlement or mask the original failure.

## Validation

Run W-test and W-time from the parent spec across the integrated R4–R6 matrix. Drain late callbacks, inspect requests, signals, reader locks and listener counts, and compare monotonic traces with turn-fetch-03’s pre-change baseline. Record the real-timer smoke result and scheduling tolerance.

```sh
node --test .pi/extensions/subagent/test/web-search.test.ts
node tools/branch-base.mjs
node tools/quality-gate.mjs --stage final_gate
```

## Evidence

- **Root cause (R4/R6):** `assertAllowedDestination` awaited `dns.promises.lookup` directly without the shared deadline or caller signal, so a stalled initial or redirect lookup ignored both timeout and cancellation until the OS resolver settled. Late completions could then proceed to fetch or map to destination errors, and a caller abort during DNS did not settle promptly. Cleanup paths also needed safe cancellation/release boundaries so rejected or hanging body cleanup could not delay settlement or mask the first terminal reason.
- **Red before implementation:** added ticket-04 regressions on top of turn-fetch-03 and ran `node --test .pi/extensions/subagent/test/web-search.test.ts` → exit 1, **225 tests, 217 passed, 8 failed**: initial DNS timeout with late resolve/reject (settled at 150 ms instead of 100 ms; late reject became destination error), redirect DNS timeout with resolve/reject/pending redirect-body cleanup (settled at 150 ms instead of 100 ms), cancel-during-DNS with late resolve/reject (settled at 150 ms instead of 20 ms), and terminal destination validation retried twice under `auto`.
- **Implementation:** `.pi/extensions/web-search.ts` now passes the shared budget signal into `assertAllowedDestination`, races the lookup via `raceWithSignal` while attaching completion/rejection handlers up front so late completions stay consumed, and maps deterministic destination failures to a non-retried `DestinationError`. Fetch transport, redirect hops and body reads use the same reason-first signal; `cancelUnreadBody` safely starts non-awaited cleanup for rejects/sync throws; reader cancel is idempotent, `releaseLock` is guarded, and `finally` disposes the budget timer and caller listener. Caller abort, timeout and provider errors preserve the first terminal reason; expiry and cancellation ignore late lookup/transport/cleanup work.
- **W-test after turn-fetch-04:** `node --test .pi/extensions/subagent/test/web-search.test.ts` → **225/225 passed**, 0 failed (final pass under loadavg 16.42→17.06; duration ~9.1 s).
- **W-time after turn-fetch-04:** `node /tmp/turn-fetch-wtime.mjs > /tmp/w-time-ticket04.jsonl` and final `/tmp/w-time-final.jsonl` → 12/12 scenarios. With 100 ms budgets: `stalled-initial-dns` settles `TimeoutError` at **100 ms** with 0 fetches (was 150 ms); `stalled-redirect-dns` settles at **100 ms** with 1 fetch and redirect-body cancel (was 150 ms/2 fetches); `caller-cancel-during-dns` settles `AbortError` at **20 ms** with 0 fetches (was 150 ms/1 fetch), late lookup resolve/reject drained with no unhandled rejection or further I/O; `caller-cancel-before-dispatch` 0 lookups/0 fetches; jina-failure/direct-stall settles at **100 ms** (30 ms direct budget); stalled first transport/body each settle at **100 ms** with no retry; streaming cancel settles at **20 ms** with body cancel; early Jina failure/direct success still succeeds at 20 ms; two early failures still surface `Direct fetch HTTP 404` at 30 ms; invalid configuration and blocked targets remain 0 lookups/0 fetches. No scenario settled after its deadline or produced a second settlement.
- **Follow-up R4–R6 review fixes:** `createDeadlineBudget` now stores a fixed monotonic deadline (later switched from wall-clock `Date.now()` to `performance.now()` for TF-WEB-001) in addition to its timer and exposes `check()` at every async boundary (before DNS/transport/redirect I/O, after waits/reads, before auto retry and before returning the final result); a delayed timer callback therefore cannot start fallback/network or return a result after the budget elapsed, while controlled clock tests remain deterministic. `raceWithSignal` accepts a late-resolve cleanup hook so a fetch `Response` that arrives after abort has its unread body cancelled once. Initial-target destination errors map to `TerminalDestinationError` (no retry), while redirect-hop destination errors remain eligible for prior auto fallback. New regressions cover late transport response cleanup after timeout and caller abort (cancel count 1, no retry/listener leak), delayed-timer elapsed deadline before fallback and on response processing (no fallback/read, body cancel 1), and Jina redirect DNS failure with a safe original URL. Final `node --test .pi/extensions/subagent/test/web-search.test.ts` → **230/230 passed**; final `node /tmp/turn-fetch-wtime.mjs` → exit 0, **12/12 scenarios**, all settlements unchanged (100 ms timeouts, 20 ms cancellation, 20/30 ms early routing, 0 requests for invalid config and blocked targets); `git diff --check` on changed files → exit 0.
- **Blocking review fixes TF-WEB-001/TF-WEB-002:** `createDeadlineBudget` now uses monotonic `performance.now()` for `deadlineAt`, `check()` and caller-abort expiry checks, so wall-clock adjustments cannot expire or extend the budget. Deadline tests control `performance.now()` separately from mocked `Date`/`setTimeout` via `enableDeadlineClock` (`advance` moves both clocks and timers, `advanceElapsed` moves both clocks without firing a delayed timer callback, `adjustWallClock` moves only the wall clock). Rejected `raceWithSignal` promises and rejected `readPage` reader awaits now call `budget.check()` before propagating, so transport or body-read rejections after the elapsed deadline surface `TimeoutError` even when the timer callback is delayed, while an earlier caller `AbortError` is preserved. New regressions cover all four delayed-timer rejection cases (direct transport, fallback transport, direct body read, fallback body read), preservation of an earlier caller abort when a late rejection arrives after the elapsed deadline, a forward wall-clock jump before the monotonic deadline (fallback still succeeds at monotonic 20 ms / wall 10020 ms), and a backward wall-clock adjustment with elapsed monotonic time (still `TimeoutError`). Verification after the fix: `node --test .pi/extensions/subagent/test/web-search.test.ts` → exit 0, **237/237 passed**, 0 failed (~4.5 s); `node /tmp/turn-fetch-wtime.mjs > /tmp/w-time-final-deadline.jsonl` → exit 0, **18/18 scenarios** (12 prior plus 4 delayed-timer rejection and 2 wall-clock scenarios): delayed direct/fallback transport and body rejections settle `TimeoutError` at monotonic 150 ms with 1/2 fetches and no retries; forward wall-clock jump succeeds at monotonic 20 ms; backward wall-clock delayed rejection settles `TimeoutError` at monotonic 150 ms; prior 100 ms/20 ms/30 ms timings and attempt counts unchanged. `git diff --check` on the changed web files → exit 0. No commit was made.
- **Cleanup/cancellation coverage:** new tests assert late DNS resolve/reject (no unhandled rejection, no fetch/retry), cancel during initial DNS, cancel during direct fallback streaming with hanging reader cleanup, cancel-vs-timeout in both orders preserving first reason (`AbortError@40 ms` vs `TimeoutError@100 ms`), pending/rejected body cleanup at the shared deadline, locked-reader release, and empty `getEventListeners` for caller and request signals after settlement. Existing timeout/abort/read-error and cancelled-fallback tests were updated to the no-fallback-on-expiry contract.
- **Supporting check:** `node --test .pi/extensions/subagent/test/extension-load.test.ts` → **39/39 passed**; `git diff --check` on changed files → exit 0.
- **Limitations / not run:** OS resolver work itself is not cancelled (late completions are ignored); a deadline cannot bound synchronous event-loop stalls or OS scheduling; the real-timer smoke was run with 120 ms tolerance under high host load (~16) and is reported separately from controlled-clock results. Per parent coordination, no commit, review, `node tools/branch-base.mjs`, or `quality-gate --stage final_gate` was run in this ticket.

Before closing #26, record the root cause, actual commands, results, failures and residual limitations. A timed-out gate is not a pass.
