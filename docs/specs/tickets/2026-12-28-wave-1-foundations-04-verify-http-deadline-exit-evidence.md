---
id: "wave1-04"
status: ready
blocked-by: ["wave1-01"]
---

# wave1-04: Verify CONS-03 shared HTTP deadline exit evidence and reuse turn-fetch-03/04

**Parent:** [Wave 1 foundations integration specification](../2026-12-28-wave-1-foundations.md)
**Requirements:** R3
**Blocked by:** wave1-01
**Status:** ready

## Scope

Verify the missing exit evidence for CONS-03 on the integrated tree by linking to and reusing the completed implementation and procedures in [turn-fetch-03](2026-12-27-git-turn-overhead-and-fetch-deadlines-03-share-fetch-budget.md) and [turn-fetch-04](2026-12-27-git-turn-overhead-and-fetch-deadlines-04-bound-lookup-and-cleanup.md). Preserve both completed tickets and their evidence; do not reimplement the shared monotonic deadline or modify `.pi/extensions/web-search.ts`. Rerun the focused offline tests and controlled-clock/real-timer observations documented in those tickets on the integrated tree, recording the missing exit evidence here: commands, revision/HEAD, host load, exit statuses, test counts/scenario outcomes, and limitations.

Read-only preflight is allowed before wave1-01 completes; no mutation or worktree changes before wave1-01's preservation record.

## Exclusions

No runtime changes to `.pi/extensions/web-search.ts` or fetch routing/retry/fallback policy, no new timeout options or budget split, no live network/provider credentials or authenticated requests, no changes to turn-fetch-03/04 files or status, and no external `blocked-by` dependency on turn-fetch tickets. No weakening of destination filtering or security checks.

## Acceptance criteria

- [ ] Focused web-search tests pass offline with no live credentials: `node --test .pi/extensions/subagent/test/web-search.test.ts`, with exact command, revision, exit code, counts, host load, and limitations recorded.
- [ ] Evidence verifies that DNS, redirects, connection, headers, bodies, and automatic fallback consume one monotonic budget; caller cancellation wins over fallback; late completions are ignored and resources are released, reusing turn-fetch-03/04's controlled-clock scenarios and documented real-timer smoke tolerance.
- [ ] Timeout, provider, redirect, and configuration tests pass offline with no live credentials; invalid configuration and blocked destinations dispatch no requests.
- [ ] Evidence links to completed turn-fetch-03/04 rather than duplicating or replacing their implementation/evidence; no production files changed by this ticket.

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
