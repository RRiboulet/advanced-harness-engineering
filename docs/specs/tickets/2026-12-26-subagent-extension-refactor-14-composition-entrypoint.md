---
id: "SUB-14"
status: done
blocked-by: ["SUB-13"]
---

# SUB-14: Compose the entry point and compatible exports

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R3, R10, R2
**Blocked by:** SUB-13
**Status:** done

## What to build

Reduce `.pi/extensions/subagent/index.ts` to fewer than 100 lines containing only composition, registration selection and compatible exports. Compose parent and child bootstraps, runtime services and adapters; keep the default factory, public named exports and `__test__` compatibility surface usable during migration. Configuration remains read at the original time, not at module import.

Importing the entry point alone must have no registration or process side effects. Constructing isolated parent and child instances with different environments must still expose the original tool/guard surfaces, legacy child selection, defaults and environment cleanup. No broad replacement factory or shared mutable context may hide the old coupling.

Before moving remaining entry-point code, characterize the composition boundary and import/factory behavior. Add or run focused import-once and isolated-instance cases, watch new failure cases fail first where applicable, and keep the passing lifecycle integration path.

## Scope

- `.pi/extensions/subagent/index.ts` reduced to composition, parent/child registration selection and compatible re-exports.
- Default factory, public named exports, `__test__` compatibility re-exports and service/registration wiring.
- Strict ESM loading, import-side-effect, isolated parent/child instance and factory shape tests.

## Exclusions

No behavior, tool/guard surface, default, environment contract or public export changes. Do not retire any proven-unused internal test export or move tests in this ticket (SUB-15), and retain public factory/named exports regardless of internal usage. No broad replacement factory, shared mutable context or new event bus. No feature additions.

## Acceptance criteria

- [x] `wc -l .pi/extensions/subagent/index.ts` reports fewer than 100 lines, and the file contains only composition, registration selection and compatible exports.
- [x] Importing the entry point once has no registration or process side effects; isolated parent and child instances with different environments expose original tool/guard surfaces, legacy child selection, defaults and environment cleanup.
- [x] Default factory, public named exports and `__test__` compatibility re-exports remain usable and compatible.
- [x] No broad replacement factory or shared mutable context hides coupling; the SUB-02 dependency graph passes with no new violations.
- [x] R1 evidence shows composition boundaries were characterized before the move and **Suite** case inventory/results match SUB-01, accounting for added cases.

## Validation

Run from the repository root:

```sh
wc -l .pi/extensions/subagent/index.ts
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Inspect the entry point for responsibilities limited to composition/registration/exports, and run strict ESM loading/factory tests and isolated parent/child instance cases.

## Evidence

- **R1 characterization before extraction:** added `.pi/extensions/subagent/test/composition-characterization.test.ts` (4 cases) and ran it on the unchanged pre-move tree: `node --test --test-concurrency=1 .pi/extensions/subagent/test/composition-characterization.test.ts` → **4/4 passed**. It pins the default/named/`__test__` export surface, import-alone purity in an isolated process (no env consumption, diagnostics, exit code or agent-dir writes), attach/legacy-child/parent selection, legacy marker cleanup timing, default factory delegation and isolated parent/child tool/guard surfaces. Pre-migration **Suite** on the unchanged production tree: `node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts` (loadavg 8.04→10.65; `/tmp/sub14-suite-before.log`) → **2,404 tests, 2,404 passed, 0 failed** (287.3s); previous HEAD (SUB-13) was 2,400/2,400, so 2,400 existing + 4 new characterization cases, 0 removed/renamed.
- **Structural guard failure first:** added `.pi/extensions/subagent/test/entrypoint-composition.test.ts`; run against the pre-move 4,751-line `index.ts` it failed with `index.ts must stay under 100 lines (found 4751)` (`/tmp/sub14-entrypoint-before-fail.log`), and passes on the extracted 91-line entry (`/tmp/sub14-entrypoint-after-pass.log`).
- **Extraction:** reduced `.pi/extensions/subagent/index.ts` from 4,751 to **91 lines**: it only registers the shared attach flag, selects attach/child/parent registration when the factory runs and re-exports the compatible public surface. Parent registration/runtime moved intact to `bootstrap/parent.ts` (the existing per-instance closure remains the state owner; no broad replacement factory, shared mutable context or new event bus was introduced). Entry-point helpers moved to `domain/worker-launch.ts` (recorded profile/tool/capability resolution, immutable launch decision/brief preparation), `worker-skills.ts` (exact skill catalogs/selection), `domain/handoff-session.ts` (inheritance justification and handoff session preparation), `domain/run-text.ts` (run text sanitization/assistant text extraction), `runtime/helpers.ts` (attach/flag/wait/exposure/timer/cwd/session-file helpers) and `composition/compatibility.ts` (`__test__`). `ROLE_BASELINE_SKILLS`/`getRoleBaselineSkills` moved to `worker-options.ts`. `EXTENSION_PATH` still resolves to `.pi/extensions/subagent/index.ts`, and attach CLI resolution still points at `attach-cli.ts`; defaults, schemas, tool/command/shortcut/event contracts, exports and environment-read timing are unchanged.
- **Compatibility evidence:** existing public factory, named exports (worker authorization, recovery, turn-budget, role baseline, wait-ref, `__test__` and type exports) and import paths remain usable. Two existing source-inspection assertions in `test/orchestrator-delegation.test.ts` were repointed to the moved constant hosts (`worker-options.ts` and `bootstrap/parent.ts`) with equivalent assertions preserved.
- **Focused checks:** `composition-characterization + export + extension-load + configuration-isolation + pure + status + architecture + lifecycle-characterization + worker launch/skill selection + context-delta` → **129/129 passed** (`/tmp/sub14-focused-1.log`); lifecycle/tool-adapter batch → **175/175 passed** (`/tmp/sub14-focused-lifecycle.log`); moved-constant source assertions → **3/3 passed** (`/tmp/sub14-focused-source.log`); strict ESM/factory/composition set → **45/45 passed**.
- **Architecture:** `node tools/subagent-architecture.mjs` → **PASS** (73 production files, 227 internal edges, 0 current violations, 0 baseline entries, 0 new violations, 0 stale entries). New edges stay within the allowed graph; no internal module imports `index.ts`; no lifecycle/plan writes were added.
- **Suite (final tree):** `node --test --test-concurrency=4 .pi/extensions/subagent/test/*.test.ts` (host-load adjustment; loadavg 6.24→7.39; 17:42:09–17:46:42Z; `/tmp/sub14-suite-final.log`) → **2,405 tests, 2,405 passed, 0 failed** (273.1s). Inventory vs previous HEAD/SUB-13 (2,400): **+5 exact new cases** (4 composition characterization + 1 entry-point guard), 0 removed/renamed. Vs SUB-01 (2,195): **+210 net**, accounting for intervening SUB-03..13 and peer additions plus these 5. Two earlier concurrency-8 integrated attempts under host-load spikes hit unrelated timing flakes (`orchestrator-reservations`, `rpc-supervisor`, `takeover-scoped-delivery`, `session-cost-lifecycle`); each failing file passed alone (35/35, 14/14, 5/5, 14/14) before the clean final Suite.
- **Other checks:** `wc -l .pi/extensions/subagent/index.ts` → `91`; `node tools/branch-base.mjs` → correct (descends `origin/dev` `aa7f60e`, 11 commits before this commit); `git diff --check` clean. SUB-14's validation does not require **Gate**; `final_gate` was not run in this ticket.
