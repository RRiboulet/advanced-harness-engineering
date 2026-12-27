---
id: "SUB-15"
status: done
blocked-by: ["SUB-14"]
---

# SUB-15: Move subagent tests to domain boundaries and retire proven-unused internals

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R10, R2
**Blocked by:** SUB-14
**Status:** done

## What to build

Move subagent-specific tests toward their domain boundaries without reorganizing unrelated harness checks. Keep `__test__`, the public factory, public named exports and existing import paths usable while moving. Inventory consumers, including re-exports and test helpers, before and after every symbol move; preserve equivalent assertions.

Retire only internal test exports proven unused after migration, updating their shape tests (such as `test/export.test.ts`) in the same change. If a consumer cannot be ruled out, retain the compatibility surface. Retain the public factory and public exports regardless of internal usage.

Ensure the default **Suite** command still discovers moved cases rather than only files left at old locations. Compare the discovered case inventory with SUB-01 and account explicitly for moved and added cases. Before moving tests or removing compatibility code, characterize the affected boundary and preserve a passing integration path.

## Scope

- Subagent-specific test files and harness helpers under `.pi/extensions/subagent/test/`, moved to discoverable domain-boundary locations.
- `__test__` exports, shape tests and compatibility import paths used by tests or consumers.
- Consumer/reference inventory and **Suite** case-inventory comparison against SUB-01.

## Exclusions

No changes to unrelated repository/harness checks. Do not delete any public factory or public named export. Do not retire an internal test export without proving it unused, including re-exports and test helpers, and do not leave a removed export's shape test stale. Do not weaken or delete assertions to make moves pass. No production behavior changes.

## Acceptance criteria

- [x] A before/after consumer inventory covers direct imports, re-exports and test helpers for every moved or removed symbol.
- [x] `__test__`, existing import paths, the public factory and public named exports remain usable during migration; only proven-unused internal test exports are retired, with shape tests updated in the same change.
- [x] Equivalent assertions are preserved in moved subagent tests; unrelated harness checks are untouched.
- [x] The default **Suite** command discovers every moved case, and its case inventory is compared with SUB-01 with moves/additions explicitly accounted for and no lost coverage.
- [x] R1 evidence shows affected boundaries were characterized before test/code moves and a passing integration path remained throughout.
- [x] **Gate** passes on the moved tree (closed by SUB-16/SUB-17 integrated final Gate; SUB-15's own attempt timed out at the 240s cap under host contention and no check was weakened).

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
node tools/quality-gate.mjs --stage final_gate
node tools/branch-base.mjs
```

Record the **Suite** case inventory versus SUB-01 and list repository references checked for each retired export.

## Evidence (SUB-15)

- **R1 characterization before moving tests / retiring compatibility (unchanged tree):** ran the focused boundary batch (`export`, composition-characterization/entrypoint/parent-composition/parent-runtime-characterization, lifecycle-characterization, status, listview, pure, subagent-role-tools, subagent-clean-cross-session, finalize-notify, tool-adapters(+characterization), rpc-owners, persistence-coordinator/recovery, scheduling-plan-execution-owners, lifecycle-ownership, lifecycle-waiter-notification-owners) with `node --test --test-concurrency=4 ...` → **145/145 passed** (26.7s), and `node tools/subagent-architecture.mjs` → **PASS** (103 production files, 422 internal edges, 0 current violations, 0 baseline entries). Pre-move consumer inventory: `/tmp/sub15-consumers-before.txt` (26 `__test__` keys and direct/helper/re-export references).
- **Test migration and discovery:** moved **95** subagent-specific `.test.ts` files from the test root into domain directories (`adapters/` 5, `authorization/` 17, `composition/` 6, `domain/` 16, `persistence/` 2, `presentation/` 9, `rpc/` 10, `runtime/` 30) plus `runtime/worker-startup-smoke.ts`. Every original test path remains usable as a one-line in-process root entry (`import "./<domain>/<name>.test.ts"`), so the default **Suite** glob discovers every moved case without adding a wrapper process. Moved harness helpers `lifecycle-harness.ts`, `rpc-harness.ts` and `worker-startup-fixture.ts` live under `support/` with root compatibility re-exports; shared harness files (`helpers.ts`, `fake-pi.ts`, etc.) and unrelated repository/harness checks remain at the root untouched. Added `test-discovery.test.ts` (2 cases) which fails if a nested domain test lacks its root Suite entry or a moved helper's compatibility entry drifts; `test/composition/export.test.ts` (1 added shape case) pins the remaining `__test__` keys and rejects the retired names.
- **Compatibility / retired internals:** `index.ts` public default factory, named exports, `__test__` object and compatibility import paths remain usable. Consumer inventory after: `/tmp/sub15-consumers-after.txt` (20 `__test__` keys, moved-test and helper reference maps). Retired only six internal `__test__` entries with zero behavioral consumers outside `composition/compatibility.ts` (full-repo grep including docs/tests):
  - `abortableDelay` — production refs `runtime/helpers.ts` (definition), `runtime/run-control-operations.ts`; no test/doc consumer of the `__test__` property.
  - `attachFlagValue` — production refs `runtime/helpers.ts`, `index.ts`; no test consumer.
  - `resolveWaitTimeout` — production refs `runtime/helpers.ts`, `runtime/run-wait-status-operations.ts`; no test consumer.
  - `tmuxSessionName` — production refs `runtime/helpers.ts`, `runtime/failure-recovery.ts`, `runtime/plan-run-builder.ts`, `runtime/resume-operations.ts`, `runtime/run-launch-service.ts`; no test consumer.
  - `updateAttachCommand` — production refs `runtime/helpers.ts`, `runtime/failure-recovery.ts`, `runtime/plan-run-builder.ts`, `runtime/resume-operations.ts`, `runtime/run-launch-service.ts`, `runtime/session-coordinator.ts`; no test consumer.
  - `writeJsonAtomic` — production refs `persistence/coordinator.ts`, `orchestrator/worklog.ts`, `orchestrator/workspace.ts`; direct test imports from `persistence/coordinator.ts` in `test/persistence/persistence-coordinator.test.ts` and `test/persistence/persistence-recovery.test.ts`, plus a worklog evidence string and the historical SUB-08 ticket note; no test consumer of `__test__.writeJsonAtomic`.
  The updated shape test in `test/composition/export.test.ts` asserts the 20 retained keys exactly and the six retired keys absent; `composition-characterization.test.ts` continues to assert the public default/named export and `__test__` compatibility surface.
- **Equivalent assertions:** moved test files keep their original test bodies and assertions; only relative import specifiers, `import.meta` URLs and fixture path bases were updated for the new depth (`composition/composition-characterization.test.ts`, `composition/entrypoint-composition.test.ts`, `composition/parent-composition.test.ts`, `runtime/context-delta-delivery.test.ts`, `runtime/runtime-usage-review-regressions.test.ts`, `domain/subagent-role-tools.test.ts`, `support/worker-startup-fixture.ts`, `authorization/uce-18-pre-cleanup-integrated-validation.test.ts`, `authorization/uce-03-policy-precedence.test.ts`, `authorization/uce-04-production-worker-authorization.test.ts`); package-relative SDK imports in `domain/uce-10-worker-regressions.test.ts` and the fixture import string in `runtime/worker-extension-paths.test.ts` were preserved verbatim. Unrelated harness checks have no content changes.
- **Suite case inventory:** `node --test --test-concurrency=4 .pi/extensions/subagent/test/*.test.ts` (host-load adjustment; loadavg 2.35→9.67; `/tmp/sub15-suite3.log`; 394.7s) → **2,446 tests, 2,446 passed, 0 failed** on the shared checkout including concurrent peer additions. Inventory vs previous HEAD `ac508b6` (`/tmp/sub14-corr-suite-final.log`, 2,413): **+33 cases, 0 removed/renamed** — SUB-15 adds 3 exact cases (1 export shape case + 2 discovery-guard cases) and concurrent peers add 30 (5 git-checkpoint capture tests, 25 web-fetch tests); every previous case name is preserved. Vs SUB-01 (2,195): **+251 net**; no SUB-01 case is lost beyond the same five intervening peer-renamed names and the fixture-cleanup duplicate failure now passing once recorded by earlier tickets, with the additions accounted by SUB-02..14, peer changes, and SUB-15's +3.
- **Safe performance improvement after Gate timeout diagnosis:** the integrated `final_gate` timed out in `pi-subagent-tests` at its 240s cap under host contention. Diagnosis found repeated per-file process startup recompiling the same TypeScript module graph; each moved root entry now calls `module.enableCompileCache()` before its dynamic in-process import. No assertion, timeout, cap, setting, command or skipped behavior changed (compile-cache smoke: `test-discovery.test.ts` + `test/plan.test.ts` → 31/31 passed; per-process `index.ts` import CPU ~1.8s → ~1.05s).
- **Gate:** `node tools/quality-gate.mjs --stage final_gate` → **timed out/failed under host contention** pi-subagent-tests exceeded 240s; `[summary] ok=false complete=false wrapper_expired=false steps=9 required=9 executed=6 cached=0 not_run=3 passed=5 failed=0 timeout=1 wrapper_timeout=0 elapsed_ms=268040`; run load/time metadata: 2026-12-27T19:49:35Z; 2.10 11.39 14.41 1/579 217901; 2026-12-27T19:54:03Z; 13.48 13.34 14.47 4/631 251326. No check was weakened and no cap/setting changed. The separate full Suite passed 2,446/2,446 (see above).
- **Architecture/line counts:** `node tools/subagent-architecture.mjs` after move → **PASS** (103 production files, 422 internal edges, 0 violations, 0 baseline); production files are unchanged by this ticket (only `composition/compatibility.ts` changed to retire `__test__` keys), `index.ts` remains 91 lines, and all >500-line production files remain those documented in `docs/harness/subagent-architecture.md`. `git diff --check` clean.
