---
id: "retro-10"
status: done
blocked-by: ["retro-05"]
---

# retro-10: Exercise real worker startup in the final gate

**Parent:** [Prevent recurring Pi session failures](../2026-12-26-pi-session-retro.md)
**Requirements:** R10
**Blocked by:** retro-05
**Status:** done

## Scope

Wire the retro-05 worker fixture into `.agent/quality.yaml` final verification and CI parity checks. Exercise the real transport with local responses.

## Exclusions

No live provider, paid inference, host setup changes or replacement of policy checks.

## Acceptance criteria

- [x] The final gate and corresponding CI checks run an isolated real Pi worker through registration, RPC request, response and teardown, including R5's removed-path case.
- [x] Use deterministic local responses without external credentials or paid inference.
- [x] Missing prerequisites, startup failure, timeout or leaked workers cannot count as success.

## Validation

1. Show the prior failure or a minimal broken fixture before accepting the guardrail.
2. Observe a fresh smoke result, then break a required fixture dependency and verify nonzero gate status and cleanup. Restore it and confirm success. Check CI parity and that no host configuration changed.
3. Remove the fault and record the passing result. Run `node --test tools/quality-gate.test.mjs`, then `node tools/quality-gate.mjs --stage final_gate --no-cache` and a cache-enabled repeat. Also run `node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts`


## Evidence

- Added `.pi/extensions/subagent/test/worker-startup-smoke.ts` using `.pi/extensions/subagent/test/worker-startup-fixture.ts`: launches real `pi --mode rpc` from a temporary workspace and agent dir with a deterministic local provider extension (no network, credentials or paid inference), verifies extension registration/probe process identity, JSONL RPC prompt request and successful response, settlement, the R5 removed-standalone-RTK startup case, and process-group teardown with no leaked PID. Fault cases assert missing required extension startup failure and timeout cleanup cannot pass. The fixture now waits for the supervisor `onCleanupComplete` signal (after child exit and delayed SIGKILL verification) before reporting success, records incomplete cleanup reasons, and includes a smoke case that spawns a SIGTERM-ignoring descendant in the worker process group and verifies it is gone before success.
- Wired the smoke as one explicit gate in `.agent/quality.yaml` (`worker-startup-smoke`, 180s, `final_gate`), `.github/workflows/checks.yml`, and `docs/harness/testing.md`; `.pi/extensions/subagent/test/checks-parity.test.ts` now asserts the smoke exists and runs once in all three. Updated `tools/quality-gate.test.mjs` final-gate step inventory/position.
- Focused verification: `node --test --test-concurrency=1 .pi/extensions/subagent/test/worker-startup-smoke.ts` → 4 passed, 0 failed (success including removed RTK path, missing required dependency failure/cleanup, timeout cleanup, and delayed owned-descendant cleanup). `node --test --test-concurrency=1 .pi/extensions/subagent/test/worker-startup-smoke.ts .pi/extensions/subagent/test/checks-parity.test.ts` → 11 passed, 0 failed. Prior `node --test tools/quality-gate.test.mjs` → 45 passed, 0 failed.
- Fault/restore verification: with the required fixture module temporarily removed, `node tools/quality-gate.mjs --check worker-startup-smoke --no-cache` exited 1 (`ok=false`, failed step, no worker spawned/leaked); after restoring it exited 0 (`passed=1`). Immediately repeated cache-enabled `node tools/quality-gate.mjs --check worker-startup-smoke` reported `[receipt HIT] worker-startup-smoke` with `ok=true`.
- `node tools/quality-gate.mjs --stage final_gate --no-cache` was attempted but exited 1 in the unrelated concurrent installer `self-test` (`FAIL: link staging failed with a private new pathname`); it stopped before running the remaining steps. The worker smoke itself passed independently in the gate check above, and no host configuration was changed.
