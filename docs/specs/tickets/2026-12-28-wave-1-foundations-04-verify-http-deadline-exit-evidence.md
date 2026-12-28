---
id: "wave1-04"
status: done
blocked-by: ["wave1-01"]
---

# wave1-04: Verify CONS-03 shared HTTP deadline exit evidence and reuse turn-fetch-03/04

**Parent:** [Wave 1 foundations integration specification](../2026-12-28-wave-1-foundations.md)
**Requirements:** R3
**Blocked by:** wave1-01
**Status:** done

## Scope

Verify the missing exit evidence for CONS-03 on the integrated tree by linking to and reusing the completed implementation and procedures in [turn-fetch-03](2026-12-27-git-turn-overhead-and-fetch-deadlines-03-share-fetch-budget.md) and [turn-fetch-04](2026-12-27-git-turn-overhead-and-fetch-deadlines-04-bound-lookup-and-cleanup.md). Preserve both completed tickets and their evidence; do not reimplement the shared monotonic deadline or modify `.pi/extensions/web-search.ts`. Rerun the focused offline tests and controlled-clock/real-timer observations documented in those tickets on the integrated tree, recording the missing exit evidence here: commands, revision/HEAD, host load, exit statuses, test counts/scenario outcomes, and limitations.

Read-only preflight is allowed before wave1-01 completes; no mutation or worktree changes before wave1-01's preservation record.

## Exclusions

No runtime changes to `.pi/extensions/web-search.ts` or fetch routing/retry/fallback policy, no new timeout options or budget split, no live network/provider credentials or authenticated requests, no changes to turn-fetch-03/04 files or status, and no external `blocked-by` dependency on turn-fetch tickets. No weakening of destination filtering or security checks.

## Acceptance criteria

- [x] Focused web-search tests pass offline with no live credentials: `node --test .pi/extensions/subagent/test/web-search.test.ts`, with exact command, revision, exit code, counts, host load, and limitations recorded.
- [x] Evidence verifies that DNS, redirects, connection, headers, bodies, and automatic fallback consume one monotonic budget; caller cancellation wins over fallback; late completions are ignored and resources are released, reusing turn-fetch-03/04's controlled-clock scenarios and documented real-timer smoke tolerance.
- [x] Timeout, provider, redirect, and configuration tests pass offline with no live credentials; invalid configuration and blocked destinations dispatch no requests.
- [x] Evidence links to completed turn-fetch-03/04 rather than duplicating or replacing their implementation/evidence; no production files changed by this ticket.

## Failure conditions

- Fallback starts after budget expiry, or a timeout surfaces a second provider error instead of the terminal timeout.
- Verification needs live credentials, network access, or real providers.
- Late completions cause further I/O, retry, result changes, unhandled rejection, or leaked readers/listeners.
- Any turn-fetch-03/04 file or completed status is modified, or evidence omits required commands/outcomes/revision/host load.
- A failure or timeout is reported as a pass.

## Validation

Run and record from the repository root:

```sh
node --test .pi/extensions/subagent/test/web-search.test.ts
```

Reuse/reproduce the offline controlled-clock scenario procedure recorded in turn-fetch-03/04 (stub resolver, transport, controlled clock) and record the documented 300 ms real-timer smoke result with its scheduling tolerance; if a historical `/tmp` script is unavailable, use the in-suite controlled-clock coverage and record that limitation explicitly instead of depending on an ephemeral file. Sanitize the environment so no live provider credentials or network are used. Record `cat /proc/loadavg`/`ps` and the revision. Manual observation: confirm `git status --short` shows no runtime changes from this ticket and the upstream turn-fetch ticket files are unchanged.

## Evidence

### Revision, environment, and scope

- Validation revision: `05728ad72975b93a2576d53381953f95e7aeab69` on local branch `w1-checks` at `.worktrees/w1-checks` (created from `feature/wave1-foundations`; `dev` `315be72df47e20c9c7ad589594ae4696b11d54c6` remains an ancestor). No production or runtime files were changed by this ticket (`git diff --name-only 05728ad -- .pi/extensions/web-search.ts` empty; after this evidence edit only the wave1-04 and wave1-05 ticket files are modified in this worktree).
- Preserved upstream tickets: completed [turn-fetch-03](2026-12-27-git-turn-overhead-and-fetch-deadlines-03-share-fetch-budget.md) and [turn-fetch-04](2026-12-27-git-turn-overhead-and-fetch-deadlines-04-bound-lookup-and-cleanup.md) remain status `done` and unchanged (`git diff --name-only 05728ad -- <both ticket paths>` empty). This evidence links to their implementation/procedures rather than duplicating or replacing them; no shared deadline code was reimplemented.
- Offline environment: `env -i PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" HOME="$HOME" LANG=C.UTF-8`, so no live provider credentials or proxy/network environment was inherited; tests stub DNS, fetch transport, and provider responses. Host load (`/proc/loadavg`): before focused suite `0.42 0.97 2.16 1/572 2260300`, after `0.79 1.04 2.17 1/572 2260432`; `ps` showed low-CPU `pi` workers and no competing load-producing process. Controlled-clock script run: before `0.73 1.02 2.16 1/572 2260470`, after `0.73 1.02 2.16 5/572 2260537`.

### Commands and results

```sh
env -i PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" HOME="$HOME" LANG=C.UTF-8 \
  node --test .pi/extensions/subagent/test/web-search.test.ts
# exit 0 — tests 237, suites 0, pass 237, fail 0, cancelled 0, skipped 0, todo 0; duration_ms 2792.289852
# includes real-timer smoke: web_fetch real-timer smoke keeps fallback inside one deadline (300.159922 ms)
```

```sh
sed 's|const repo = "/home/ubuntu/advanced-harness-engineering";|const repo = "/home/ubuntu/advanced-harness-engineering/.worktrees/w1-checks";|' \
  /tmp/turn-fetch-wtime.mjs > /tmp/w1-checks-wtime.mjs
env -i PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" HOME="$HOME" LANG=C.UTF-8 \
  node /tmp/w1-checks-wtime.mjs > /tmp/w1-checks-wtime.jsonl
# exit 0 — 18/18 controlled-clock scenarios (stubbed DNS, transport, streams and controlled wall/monotonic clocks)
```

Controlled-clock scenario outcomes (monotonic settlement time; attempt counts from logged lookups/fetches):

| Scenario | Settlement (ms) | Outcome | Lookups / fetches | Resource/cancellation observation |
|---|---:|---|---:|---|
| `jina-fail-70-then-direct-stall` | 100 | `TimeoutError` | 2 / 2 | both attempt signals aborted at 100 ms; 70 ms Jina failure leaves only 30 ms direct budget |
| `stalled-first-transport` | 100 | `TimeoutError` | 1 / 1 | first transport aborted at deadline; no fallback |
| `stalled-first-body` | 100 | `TimeoutError` | 1 / 1 | body cancel at 100 ms; no fallback |
| `stalled-initial-dns` | 100 | `TimeoutError` | 1 / 0 | no fetch dispatched; late resolver ignored by in-suite coverage |
| `stalled-redirect-dns` | 100 | `TimeoutError` | 2 / 1 | redirect lookup bounded by same deadline; no second fetch |
| `caller-cancel-before-dispatch` | 0 | `AbortError` | 0 / 0 | no DNS or fetch |
| `caller-cancel-during-dns` | 20 | `AbortError` | 1 / 0 | no fetch after cancellation |
| `caller-cancel-during-streaming` | 20 | `AbortError` | 1 / 1 | signal aborted and body cancel at 20 ms |
| `early-jina-failure-then-direct-success` | 20 | success | 2 / 2 | one auto retry against original URL; bounded preview succeeds |
| `two-early-failures` | 30 | `Direct fetch HTTP 404` | 2 / 2 | direct provider error surfaced, not timeout |
| `invalid-config-no-request` | 0 | error (`FETCH_PROVIDER must be auto, jina or direct.`) | 0 / 0 | invalid configuration dispatches no requests |
| `blocked-destination-no-request` | 0 | error (`Destination address is not allowed.`) | 0 / 0 | blocked target dispatches no requests |
| `delayed-direct-transport-reject` | 150 | `TimeoutError` | 1 / 1 | delayed timer/rejection after elapsed deadline still timeout; no retry |
| `delayed-fallback-transport-reject` | 150 | `TimeoutError` | 2 / 2 | fallback rejection after elapsed deadline remains timeout |
| `delayed-direct-body-reject` | 150 | `TimeoutError` | 1 / 1 | body rejection after elapsed deadline remains timeout |
| `delayed-fallback-body-reject` | 150 | `TimeoutError` | 2 / 2 | fallback body rejection after elapsed deadline remains timeout |
| `wall-clock-forward-jump` | 20 | success | 2 / 2 | wall-clock jump does not expire monotonic budget |
| `wall-clock-backward-elapsed-reject` | 150 | `TimeoutError` | 1 / 1 | monotonic elapsed time still enforces deadline after backward wall jump |

The focused suite additionally covers late DNS resolve/reject without unhandled rejection or further I/O, cancel during initial DNS and direct fallback streaming, cancel-vs-timeout in both orders preserving the first terminal reason, pending/rejected body cleanup at the shared deadline, reader release and abort-listener detachment, delayed-timer rejection paths, and per-hop destination/redirect/NAT64 filtering. All timeout, provider, redirect, and configuration tests passed with no live credentials.

### Real-timer smoke tolerance and limitations

- The documented real-timer smoke uses a 300 ms budget with Jina failing at 150 ms and a stalled direct fallback, asserting settlement before 300 ms + 120 ms scheduling tolerance (strictly less than the 150 ms extra interval of a renewed budget). Observed elapsed in the focused run was **300.159922 ms** — within tolerance and consistent with one shared budget; the tolerance absorbs scheduling noise only.
- `/tmp/turn-fetch-wtime.mjs` was still available historically but hardcoded the main checkout path; it was copied once with only the `repo` path changed to this worktree and run with a sanitized environment. The reproducible coverage for the scenarios is the in-suite controlled-clock tests in `.pi/extensions/subagent/test/web-search.test.ts`; the evidence does not rely on the `/tmp` script as the only reproduction record.
- OS resolver work is not interruptible (late completions are ignored); the deadline bounds waiting, not synchronous event-loop stalls or OS scheduling delay. No full quality gate, timing campaign, network access, or live provider request was run for this ticket.
