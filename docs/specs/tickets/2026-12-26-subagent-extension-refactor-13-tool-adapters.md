---
id: "SUB-13"
status: done
blocked-by: ["SUB-05", "SUB-11", "SUB-12"]
---

# SUB-13: Make tool adapters thin

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R4, R2
**Blocked by:** SUB-05, SUB-11, SUB-12
**Status:** done

## What to build

Reduce tool adapters to input validation, translation to runtime operations/read-only views, and output/result translation. They must not schedule work, persist state, mutate lifecycle state or render TUI content. Route user actions through the runtime operations put in place by earlier tickets.

Preserve tool names, schemas, results, errors, management-tool exposure, commands, shortcuts, event contracts and user-visible output. Compare tool results and refusals against characterization for queued, active, stalled, interrupted and completed runs.

Before moving handlers, characterize each affected tool boundary and error/refusal surface. Add adapter-focused tests and failure cases, watch new cases fail first where applicable, and keep a passing lifecycle integration path.

## Scope

- Tool registration/handlers and management-tool/command/shortcut adapters currently in `.pi/extensions/subagent/index.ts`.
- Adapter input validation and translation to runtime operations/read-only views.
- Tool schema/result/error characterization and focused adapter tests, including stale-state refusals.

## Exclusions

No tool names, schemas, result/error shapes, management exposure, commands, shortcuts or event-contract changes. No scheduling, persistence or lifecycle transition logic in adapters. No presentation redesign (SUB-05), RPC protocol change (SUB-12) or scheduling rule change (SUB-11).

## Acceptance criteria

- [x] Tool adapters only validate/translate inputs and outputs and invoke runtime operations or read-only views; imports follow the SUB-02 allowed graph with no new violations.
- [x] Adapters contain no scheduling, persistence or lifecycle status mutations.
- [x] Tool results and refusal errors match characterization for queued, active, stalled, interrupted and completed runs.
- [x] Tool names, schemas, management-tool exposure, commands, shortcuts and event contracts remain compatible.
- [x] R1 evidence shows tool boundaries were characterized before moving handlers and **Suite** case inventory/results match SUB-01, accounting for added cases.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Inspect adapter imports against the SUB-02 report and run focused tool schema/result/error compatibility tests (including management exposure, commands, shortcuts and extension loading).

## Evidence

- **R1 characterization before extraction:** added `.pi/extensions/subagent/test/tool-adapters-characterization.test.ts` (5 cases) and ran it on the unchanged pre-extraction tree: `node --test --test-concurrency=1 .pi/extensions/subagent/test/tool-adapters-characterization.test.ts` → **5 passed, 0 failed** (`/tmp/sub13-characterization-before.log`). It pins exact tool parameter property sets/descriptions, management exposure, `/subagent-inspect` command and `alt+s` shortcut registration, and tool results/refusals/durable effects for queued, active, stalled, interrupted and completed runs plus unknown/invalid refusals and the clean summary. The pre-extraction **Suite** (with the characterization cases and the intentionally-missing adapter unit file) discovered 2,392 tests: 2,391 passed and 1 intentional `ERR_MODULE_NOT_FOUND` failure from `tool-adapters.test.ts`; previous HEAD (SUB-12) was 2,386/2,386, so 2,391 passing pre-migration cases = previous HEAD + 5 characterization cases.
- **Unit-first failure:** added `.pi/extensions/subagent/test/tool-adapters.test.ts` (9 adapter cases) before the adapter modules existed; the focused run failed first with `ERR_MODULE_NOT_FOUND` for `adapters/commands.ts` (`/tmp/sub13-adapters-before.log`).
- **Extraction:** moved all tool/management-tool/command/shortcut handlers out of `index.ts` into `adapters/*`: narrow `SubagentToolRuntime`/`SubagentCommandRuntime` contracts (`tool-runtime.ts`, `command-runtime.ts`), per-tool adapters (`subagent-tool.ts`, `wait-tool.ts`, `status-tool.ts`, `cancel-tool.ts`, `interrupt-tool.ts`, `resume-tool.ts`, `clean-tool.ts`, composed by `management-tools.ts`) and `commands.ts`. Adapters only validate/translate inputs and format outcomes from injected runtime operations or read-only presentation views; they contain no scheduling, persistence, lifecycle/run-status mutation or TUI component installation. `index.ts` implements the narrow runtime objects over the existing owners and registers the exact original tool/command/shortcut definitions, exposure and render hooks. Largest new adapter module is 155 lines; no behavior, schema, result/error text, management exposure, command/shortcut or event-contract change.
- **Focused checks after extraction:** `tool-adapters.test.ts` + characterization + lifecycle/exposure focused run → **25/25 passed** (`/tmp/sub13-focused-1.log`); tool/wait/interrupt/handoff/plan-status/cancel characterization batch → **81/81 passed** (`/tmp/sub13-focused-2.log`); broader adapter/presentation/inspector/widget/clean/reload/shutdown/configuration/load/architecture/guardrail batch → **225/225 passed** (`/tmp/sub13-focused-3.log`). Includes frozen-snapshot non-mutation, validation refusals without runtime calls, queued/active/stalled/interrupted/completed tool results, management exposure, command/shortcut behavior and extension loading.
- **Architecture:** `node tools/subagent-architecture.mjs` → **PASS** (66 production files, 190 internal edges, 0 current violations, 0 baseline entries, 0 stale/new violations). New edges stay in `adapters -> {adapters, domain, presentation}`; no cycles and no internal `index.ts` import.
- **Suite:** `node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts` (loadavg 2.56 at start; 16:55:53Z–16:59:56Z; `/tmp/sub13-suite-after.log`) → **2,400 tests, 2,400 passed, 0 failed** (242.8s). Inventory vs previous HEAD/SUB-12 (2,386): **+14 exact new cases** (5 characterization + 9 adapter units), 0 removed/renamed. Vs SUB-01 (2,195): **+205 net**, accounting for intervening SUB-03..13 and peer additions plus these 14. Pre-extraction inventory was 2,391 passing cases + the intentional failing adapter file; the final inventory contains all of them plus the 9 now-passing adapter cases.
- **Gate:** `node tools/quality-gate.mjs --stage final_gate --keep-going` → 8 of 9 steps passed; `pi-subagent-tests` timed out at the configured 240s under host loadavg 7.05 (`/tmp/sub13-gate.log`; partial 2,355 tests, 2,350 passed, 1 unrelated `takeover-scoped-delivery` wait timeout and 4 cancelled at wrapper expiry). The same integrated tree passed the full **Suite** 2,400/2,400 separately; no check or timeout was weakened. `node tools/branch-base.mjs` → correct (descends `origin/dev` `aa7f60e`, 10 commits before this commit). `git diff --check` clean.
