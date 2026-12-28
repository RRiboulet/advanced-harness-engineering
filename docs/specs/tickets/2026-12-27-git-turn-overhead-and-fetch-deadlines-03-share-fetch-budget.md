---
id: "turn-fetch-03"
status: done
blocked-by: []
---

# turn-fetch-03: Give automatic fallback only the remaining request time

**Parent:** [Reduce per-turn Git overhead and bound web fetch latency](../2026-12-27-git-turn-overhead-and-fetch-deadlines.md)
**Requirements:** R4 (transport and fallback), R5, R6 (retry boundary)
**Blocked by:** None
**Status:** done

## Scope

Exercise the registered `web_fetch` tool offline. In `.pi/extensions/web-search.ts`, start one monotonic budget before lookup and enforce it across transport, redirects, headers, body reads and fallback. Document the shared budget in the web tool docs. Keep `WEB_FETCH_TIMEOUT_MS ?? FETCH_TIMEOUT_MS`, positive-integer parsing and the 30,000 ms default.

## Exclusions

No fixed provider split, new options, Brave search changes or loosened destination checks. Waiting on non-abortable DNS and cleanup races are covered by turn-fetch-04.

## Acceptance criteria

- [x] Capture W-time traces for all R4–R6 scenarios on the unchanged revision, including stalled DNS and caller cancellation, for comparison by both fetch tickets.
- [x] With 100 ms total, a Jina failure at 70 ms leaves at most 30 ms. Stalled first transport, headers or body time out at 100 ms without retry. Expiry is not replaced by a provider error.
- [x] Only auto retries once against the original URL. Early failure then timely success returns the normal bounded preview; two early failures expose the direct error. Pre-abort or cancellation between attempts prevents dispatch or retry respectively.
- [x] Verify direct-only precedence, explicit providers and per-hop filtering. Invalid configuration sends no requests and blocked targets receive none.

## Validation

Run W-test and W-time from the parent spec with a controlled clock, stub resolver, transport and streams. Compare attempt counts, settlement times and errors against baseline. Include a real-timer smoke case with documented tolerance smaller than the extra interval.

```sh
node --test .pi/extensions/subagent/test/web-search.test.ts
```

## Evidence

- **Root cause (R4/R5):** `web_fetch` called `requestSignal(signal, timeout)` separately for the Jina attempt and the auto fallback, so each attempt received a fresh full timeout (up to 2× the configured budget). Auto also retried after a timeout because the catch only checked caller cancellation, not budget expiry; a stalled body/TLS transport could therefore fall back and succeed after the deadline.
- **Offline baseline before runtime edits (HEAD `ac508b6`, `web-search.ts` unchanged):** `node --test .pi/extensions/subagent/test/web-search.test.ts` → 205/205 passed. Controlled-clock W-time (`node /tmp/turn-fetch-wtime.mjs > /tmp/w-time-baseline.jsonl`; 12 scenarios with stubbed DNS, transport and body streams, logging monotonic start/attempt/abort/settlement) recorded:
  - 100 ms budget, Jina 503 at 70 ms, direct stalled: direct attempt at 70 ms; both signals aborted at 170 ms; settled `TimeoutError` at **170 ms** (budget renewed).
  - Stalled first transport: second direct attempt dispatched at 100 ms, settled `TimeoutError` at **200 ms** with 2 fetches.
  - Stalled first body: body cancel at 100 ms, then direct fallback succeeded at 100 ms with 2 fetches instead of timing out.
  - Caller pre-abort: 1 DNS lookup and 1 fetch dispatched before `AbortError`.
  - Stalled initial/redirect DNS and cancellation during DNS: baseline did not settle at the deadline (initial DNS settled success at 150 ms; redirect DNS attempted fetch at 150 ms; cancel-during-DNS attempted fetch at 150 ms) — these are handed to turn-fetch-04.
  - Early Jina failure at 20 ms then direct success settled at 20 ms with 2 fetches; two early failures surfaced `Direct fetch HTTP 404` at 30 ms; invalid configuration and blocked literal destinations made 0 lookups and 0 fetches.
- **Red before implementation:** added ticket-03 regressions first and ran `node --test .pi/extensions/subagent/test/web-search.test.ts` on the unchanged runtime → exit 1, **214 tests, 207 passed, 7 failed** (shared-budget expiry/late error, stalled transport retry, stalled body retry, updated timeout reader fallback expectation, pending/rejected body cleanup at deadline, pre-abort; the pre-abort case also had a missing test-context parameter corrected before implementation, with its actual baseline behavior captured in W-time above).
- **Implementation:** `.pi/extensions/web-search.ts` now starts one `createDeadlineBudget` before destination lookup; its single `AbortSignal` is shared by Jina, direct fallback, redirects, fetch transport and body reads. `raceWithSignal` makes transport/response waits observe the shared reason; expiry throws `TimeoutError` (not a provider error); pre-aborted callers dispatch no DNS/fetch; only `auto` retries once against the original URL while time remains; cleanup-triggered caller abort preserves an already-terminal provider status; per-call timer/listener cleanup runs in `finally`. README and the tool description document the shared budget and `WEB_FETCH_TIMEOUT_MS ?? FETCH_TIMEOUT_MS` (positive integer, 30,000 ms default).
- **W-test after turn-fetch-03:** `node --test .pi/extensions/subagent/test/web-search.test.ts` → **214/214 passed**, 0 failed.
- **W-time after turn-fetch-03:** `node /tmp/turn-fetch-wtime.mjs > /tmp/w-time-ticket03.jsonl` → 12/12 scenarios ran. 70 ms failure/100 ms deadline now aborts both signals at 100 ms and settles `TimeoutError` at **100 ms**; stalled transport settles at **100 ms** with 1 fetch; stalled body settles at **100 ms** `TimeoutError` with 1 fetch and body cancel; pre-abort is 0 lookups/0 fetches. DNS wait issues remained (initial DNS settled at 150 ms; redirect DNS at 150 ms; cancel-during-DNS at 150 ms), matching the turn-fetch-04 exclusion.
- **Real-timer smoke:** test `web_fetch real-timer smoke keeps fallback inside one deadline` uses a 300 ms budget, fails Jina at 150 ms, stalls direct, and asserts settlement before 300+120 ms tolerance (< the 150 ms extra interval of the old renewed budget); observed ~300.9 ms in the focused run (host loadavg ~16 throughout timing runs, so the documented tolerance is scheduling noise only).
- **Follow-up routing preservation (R5):** initial target destination validation failures remain terminal, but a Jina redirect destination failure is a provider attempt failure and stays eligible for the prior auto route to the safe original URL. Added regression `web_fetch falls back to the safe original URL after a Jina redirect lookup failure` (Jina redirect DNS failure → direct fetch succeeds; lookups remain per-hop and every redirect still passes destination filtering). `node --test .pi/extensions/subagent/test/web-search.test.ts` → **230/230 passed**; `node /tmp/turn-fetch-wtime.mjs` → 12/12 scenarios with unchanged routing timings (early Jina failure/direct success at 20 ms, two early failures `Direct fetch HTTP 404` at 30 ms, blocked target 0 requests).
- **Remaining limitations:** OS resolver work is not interruptible; its late completion is ignored by turn-fetch-04's race. The deadline bounds waiting, not synchronous event-loop stalls or scheduling delay (reported separately). No full quality gate or branch-base run was performed in this ticket (coordinated by the parent).
