---
id: "wave21-01"
status: done
blocked-by: []
---

# wave21-01: Make adaptive warn direct-first with full rendered-prompt coverage

**Parent:** [Wave 2.1 direct-first adaptive execution specification](../2026-12-28-wave-2-1-direct-first-execution.md)
**Requirements:** R1
**Blocked by:** None
**Status:** done
**Conflict group:** shared delegation prompt/runtime/tests (serialize conflicting prompt/test edits with wave21-02; no overlapping edits)

## Scope
Build on the opt-in adaptive guidance from [wave2-06](2026-12-28-wave-2-adaptive-execution-06-opt-in-adaptive-model-guidance.md) without rewriting its historical evidence. In opt-in adaptive `warn`, remove the rendered prompt contradictions at `.pi/extensions/orchestrator/delegation.ts` lines 7049 and 7067: no forced `coder` override route and no "direct parent editing unlocks" unlock-gate wording when direct edits are allowed. Guidance stays direct-first and advisory: model judgment decides; simple, known-file, typo, or QA work may proceed directly with proportional verification; complex, multi-file, ambiguous, or high-risk work should consider delegation and independent review/security based on benefit and risk. Preserve explicit `enforce`/`off`/direct semantics, `/delegation` toggles, roles, disabled-role handling, and mandatory safety, high-risk, review, and security gates. Add full **rendered-prompt** tests covering all six modes (`qa`, `debug`, `review`, `implement`, `quick-fix`, `security`) × roles enabled/disabled × bypass (`!direct` and not) and **late appended sections**, asserting stable output per config and absence of stale always-delegate/override/unlock phrases.

## Exclusions
No deterministic router, regex workflow classifier, turn-mode authority, or execution-choice model call. No forcing a worker for direct simple work. No new contradiction or stale always-delegate/override/unlock text. No weakening or replacing safety, high-risk, review, security, or verification gates. No changes to explicit `enforce`/`off`/direct semantics, `/delegation` toggles, roles/capabilities, or worker ceilings. No default promotion, no live model/network spend, and no fragment-only test coverage that skips full renders or late sections.

## Acceptance criteria
- [x] Opt-in adaptive `warn` renders direct-first, model-judged advisory guidance with no forced `coder` override or unlock-gate contradiction at lines 7049/7067; `enforce`/`off`/direct, toggles, roles, and mandatory safety/review/security exits remain unchanged and observable.
- [x] Full rendered-prompt matrix tests cover six modes × roles enabled/disabled × bypass states plus late appended sections, asserting byte-stable output per config and absence of stale always-delegate/override phrases; inspecting `formatAdaptiveDelegationSection` and `formatTurnDirective` confirms no new routing heuristic or authority path.
- [x] Adaptive `enforce` full renders keep caps, disabled roles, and review/security gates enforced without warn's advisory-only / not-a-router wording; `warn`, `!direct`, `off`, defaults, and gates remain unchanged.

## Failure conditions
- Direct simple work still forces a worker, or contradictory override/unlock text remains in a rendered adaptive `warn` prompt.
- A deterministic router, regex workflow classifier, turn-mode authority, or guidance model call is added.
- Safety, high-risk, review, security, or verification checks weaken; explicit `enforce`/`off`/direct or `/delegation` behavior changes; or default config changes without approval.
- Tests inspect only fragments instead of full rendered prompts and late sections, or live spend is used for verification.

## Validation
```sh
node --test .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts .pi/extensions/subagent/test/uce-09-delegation-and-workflow-compatibility.test.ts .pi/extensions/subagent/test/authorization/uce-09-delegation-and-workflow-compatibility.test.ts
```
Manual: inspect the rendered matrix snapshots for all six modes × roles enabled/disabled × bypass plus late appended sections; inspect `formatAdaptiveDelegationSection` and `formatTurnDirective`; grep adaptive output for absence of forced-coder/unlock/always-delegate wording and for no new classifier/router; confirm defaults remain `mode: "warn"` and `adaptiveGuidance: false` unless explicitly opted in.

## Evidence

### Revision and changes

- **Tested revision:** `e738efaa29d98a9fed2ba53594f005a377e373c5` (`e738efa`) on `feature/wave2-adaptive` with uncommitted working-tree implementation; no branch switch, commit, push, live run, or gate was performed. Existing dirty tickets and untracked pilot evidence were preserved; concurrent tools/bench edits were not touched.
- **Code:** `.pi/extensions/orchestrator/delegation.ts` makes opt-in adaptive `warn` direct-first and advisory. Removed the adaptive forced-coder `Override: route edit/build via ...` line and the `then direct parent editing unlocks` wording, replacing them with model-judged direct-first guidance, an explicit advisory escape line, and a neutral steer/oracle rule. `formatModeDirective`/`formatTurnDirective` keep their six per-mode advisory directives and disabled-role notes. Default `Delegate by default`/override wording, explicit `enforce`/`off`/direct semantics, `/delegation` toggles, roles, caps, discovery budgets, and mandatory safety/high-risk/review/security gates are unchanged. No router, regex classifier, turn-mode authority, or guidance model call was added.
- **Tests/docs:** `.pi/extensions/subagent/test/orchestrator-delegation.test.ts` adds a 24-cell full-rendered-prompt matrix (6 modes × roles enabled/all-disabled × `!direct`/normal) with late appended section/context-delta markers, stable full renders per key, one static section and one rendered prefix hash per config, disabled-role notes, stale-phrase/unlock absence, and default/enforce/off checks. `.pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts` adds the matching runtime matrix through emitted mode deltas and late sections. `docs/harness/extensions.md` and `docs/harness/skills.md` document direct-first/capability-aware candidates.

### Red/green and validation commands

- **Red (before implementation):** `node --test --test-name-pattern="wave21" .pi/extensions/subagent/test/orchestrator-delegation.test.ts` failed on stale `Delegate by default`/override/unlock text; `node --test --test-name-pattern="wave21" .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts` failed with `stale guidance phrase in enabled/qa/false`. (Initial import error was only the new exported constants before the red assertion run.)
- **Green targeted:** same wave21-pattern commands after implementation → unit `4/4` matched tests passed (`wave2-06`, `Ticket 06 (RB-4)`, `wave21-01`, `wave21-02`); runtime `3/3` (`wave2-06`, `wave21-01`, `wave2-08`) passed.
- **Ticket 01 validation:** `node --test .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts .pi/extensions/subagent/test/uce-09-delegation-and-workflow-compatibility.test.ts .pi/extensions/subagent/test/authorization/uce-09-delegation-and-workflow-compatibility.test.ts` → exit `0`, **316 tests, 316 pass, 0 fail**, duration_ms `30619.126875` (host load before run `1.00 0.68 0.51`).
- **Surrounding compatibility:** `node --test .pi/extensions/subagent/test/wave2-08-compact-context.test.ts .pi/extensions/subagent/test/extension-load.test.ts` → exit `0`, **52 pass, 0 fail**; no stale adaptive phrase/unlock match remains in adaptive output; default non-adaptive lines remain intentionally intact.
- **Follow-up review fixes (disabled/huge config, enforce distinction):** `formatAdaptiveDelegationSection` uses bounded lists/fields so a huge custom config (long role names/descriptions/tools, many exempt extensions, huge numeric caps, long `directPrefix`) stays below its bound without hitting the global truncation clamp; adaptive `enforce` renders `Enforcement active` plus enforce-mode directives without direct-first/escape wording, while `warn` keeps direct-first advisory wording and disabled-role notes state direct `bash` tests when `coder` is disabled. `formatTurnDirective` bounds the custom `directPrefix` in adaptive disabled-role notes and bypass suffixes so late mode deltas stay bounded. `orchestrator-delegation.test.ts` covers these cases (`wave21 follow-up`).
- **Combined wave21 verification:** `node --test .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts .pi/extensions/subagent/test/orchestrator-context-deltas.test.ts .pi/extensions/subagent/test/context-delta-delivery.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/uce-09-delegation-and-workflow-compatibility.test.ts .pi/extensions/subagent/test/authorization/uce-09-delegation-and-workflow-compatibility.test.ts` → exit `0`, **356 tests, 356 pass, 0 fail**; targeted `wave21|wave2-06` run on delegation/runtime/context-delta → exit `0`, **7 tests, 7 pass, 0 fail**. Surrounding compatibility batch (`wave2-08-compact-context`, `extension-load`, `onboarding-flow`, `presentation/human-progress`, `orchestrator-policy-sec-regressions`, `uce-03-policy-precedence`, `uce-05-live-policy-and-rejection-suppression`) → exit `0`, **93 pass, 0 fail**. `git diff --check` clean.

### Full rendered-matrix and defaults checks

- Matrix: 24 unique full renders (6 modes: `qa`, `debug`, `review`, `implement`, `quick-fix`, `security` × 2 role states enabled/all-disabled × 2 bypass states normal/`!direct`), plus late appended `## Late appended section` and `kind="progress"` context-delta markers present in every full render. Static adaptive section set size `1` per role config; rendered prefix hash set size `1` per role config; all 24 full prompts distinct; repeat renders byte-identical.
- Section/prefix hashes (SHA-256): default `warn` `2dc8e7d3c9aaf60690c3104ece597e1cf1be66d3537d649e91974edd2b85b9ef` (2347 chars, unchanged); adaptive `warn` `0cdd39909ed4b538229808a92f2e72a7a7b674c3e3bae7c3f0074da9fc2b2ed7` (2066 chars); adaptive `warn` all-disabled `04b3eeec843803115827176558612c191e5d1b235a8040bae18623d9933911e3` (2186 chars). Compact skills fixture hash `4b5266ede734d1f3c584e0afe56c4b06f7012e523a61ddf9a8c537b3aa0137cc` (331 chars).
- Defaults/safety: production defaults remain `mode: "warn"`, `adaptiveGuidance: false`; adaptive remains opt-in via `PI_HARNESS_ADAPTIVE=1`. Explicit `enforce`/`off`/direct, disabled-role handling, `orchestrator_record_review`, review/security gates, and caps remain observable in rendered output. No permissions/routing/policy/gate changes.

### Wave 2.1 review finding 6 correction (adaptive enforce authority wording)

- **Correction:** `formatAdaptiveDelegationSection` previously emitted `Model-judged guidance (advisory only; you decide strategy): Not a router or authority...` even in `mode: "enforce"`, contradicting `Enforcement active`. Enforce now renders `**Enforced guidance (not optional strategy):**` stating that caps, discovery budgets, disabled roles, and review/security gates stay enforced, while `warn`/`off` keep the original advisory text and `!direct` keeps its bypass suffix. No gate, cap, routing, permission, or default behavior changed; warn/off sections remain byte-identical and all adaptive sections remain bounded (default all-disabled enforce `2320` chars, no global clamp truncation).
- **Tests:** Added full-rendered enforce matrices in `.pi/extensions/subagent/test/orchestrator-delegation.test.ts` and `.pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts` (six modes × roles enabled/all-disabled × bypass plus late appended sections), pinning per-config byte stability, enforcement language, disabled-role/security/review gates, and absence of advisory-only/not-a-router/override/unlock wording; updated wave2-06/wave21 enforce assertions and kept warn assertions pinned.
- **Red/green:** `node --test --test-name-pattern="wave21-01 enforce" .pi/extensions/subagent/test/orchestrator-delegation.test.ts` initially failed (`0` pass, `1` fail) on the misrendered enforce full prompt; after the fix, `node --test --test-name-pattern="wave2-06|wave21" .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts` passed `8/8`. Ticket 01 validation command passed **319 tests, 319 pass, 0 fail**; `node --test .pi/extensions/subagent/test/orchestrator-context-deltas.test.ts` passed `15/15`; `node --test .pi/extensions/subagent/test/wave2-08-compact-context.test.ts` passed `3/3`. No live model/provider/network call, credentials, full suite, quality gate, or commit was run.

### Limitations

- No full test suite, quality gate, live model/provider/network call, credentials, or commit was run. Concurrent dirty/untracked files from other workers (including tools/bench and pilot evidence) remain untouched and are not part of this ticket's tested code.
