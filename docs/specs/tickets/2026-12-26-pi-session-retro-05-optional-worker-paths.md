---
id: "retro-05"
status: done
blocked-by: []
---

# retro-05: Recover from stale optional worker extensions

**Parent:** [Prevent recurring Pi session failures](../2026-12-26-pi-session-retro.md)
**Requirements:** R5
**Blocked by:** None
**Status:** done

## Scope

Trace inherited extension paths through worker launch. Add a reusable isolated startup fixture for retro-10.

## Exclusions

No edits to host settings, fallback for required policy modules or gate wiring.

## Acceptance criteria

- [x] Removing standalone RTK while retaining bundled RTK must not prevent a new worker from starting or register the handler twice.
- [x] Identify the stale optional entry in diagnostics.
- [x] Missing required extensions, unknown dependencies and authorization failures must not be silently ignored.

## Validation

1. Show the prior failure or a minimal broken fixture before accepting the guardrail.
2. Launch from temporary agent directories with standalone, bundled, duplicate and removed optional paths. Observe initialization, handler count and completion; a missing required policy extension must block launch. Reuse this fixture in R10.
3. Remove the fault and record the passing result. Run `node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts`


## Evidence

- Red before the fix: `node --input-type=module -e 'import { resolveWorkerExtensions } from "./.pi/extensions/subagent/configuration.ts"; console.log(JSON.stringify(resolveWorkerExtensions("/home/ubuntu/advanced-harness-engineering/.pi/extensions/subagent/index.ts", { PI_SUBAGENT_WORKER_EXTENSIONS: "/tmp/stale-standalone/rtk.ts" })))'` returned `["/tmp/stale-standalone/rtk.ts"]` with no stale diagnostic and no bundled-RTK fallback.
- Implemented `resolveWorkerExtensionPlan` in `.pi/extensions/subagent/configuration.ts` and wired launch diagnostics/logging in `.pi/extensions/subagent/index.ts`: stale optional RTK entries are diagnosed and replaced/deduplicated with the bundled copy, required missing paths and unknown builtins are surfaced, inaccessible paths throw, and a missing required policy/module path blocks launch.
- Added `.pi/extensions/subagent/test/worker-extension-paths.test.ts` and reusable `.pi/extensions/subagent/test/worker-startup-fixture.ts`: temporary standalone/bundled/duplicate/removed RTK paths are loaded through real Pi `discoverAndLoadExtensions` and assert one `tool_call` handler; missing required extensions, unknown dependencies, unknown builtins, inaccessible paths, and missing policy modules fail loudly; production launch exposes the stale path diagnostic and one bundled extension.
- Green focused: `node --test --test-concurrency=1 .pi/extensions/subagent/test/worker-extension-paths.test.ts .pi/extensions/subagent/test/checks-parity.test.ts` → 10 passed, 0 failed. Affected existing suites `configuration-isolation.test.ts subagent-role-tools.test.ts pure.test.ts architecture.test.ts` also passed (52 passed) including forwarded/deduplicated extension contracts.
- Full suite run `node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts` → 2,232 tests, 2,227 passed, 5 failed; none of the failures were in retro-05 files (they were concurrent `todos-tool`, `orchestrator-delegation`, and `uce-gate-review-remediation` changes).
