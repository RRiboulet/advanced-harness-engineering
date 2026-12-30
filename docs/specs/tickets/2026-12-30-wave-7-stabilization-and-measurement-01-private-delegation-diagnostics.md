---
id: "wave7-01"
status: done
blocked-by: []
---

# wave7-01: Keep malformed delegation configuration private (W7-R1)

**Parent:** [Wave 7 stabilization and measurement specification](../2026-12-30-wave-7-stabilization-and-measurement.md)
**Requirements:** W7-R1
**Blocked by:** None
**Status:** done
**External conditions:** None.
**Conflict group:** `.pi/extensions/orchestrator/{delegation.ts,delegation-runtime.ts}` and the loader/notification suites `orchestrator-delegation.test.ts`, `onboarding-health.test.ts`, `wave6-session-cost-visibility.test.ts` are one-owner-at-a-time; 01 is first and must not edit wave7-02 takeover or wave7-03 display-parity files.

## Scope
Fix the malformed-config leak in the existing delegation loader and runtime forwarding; do not build a new diagnostics framework. In `readJsonSafe`/`readDelegationConfig`, replace parser and read details with fixed, bounded warning strings naming the logical source and failure class (`invalid JSON` versus `unreadable file`). Keep `warnings: string[]`, source precedence, trust checks, defaults, valid-layer handling and the existing deduplication/notification path. Reproduce the `INERT_7F3A` leak first with disposable agent/project directories, synthetic markers in paths and malformed contents, a controlled read error and a capturing fake UI. Exercise onboarding health and session-cost consumers through their real paths.

## Exclusions
No file excerpts, absolute paths, raw exceptions, stacks or user values in warnings, deduplication state or notifications; no new config, diagnostics framework, store, event schema or UI; no weakening source precedence, trust checks, defaults or valid-layer application; no real profiles, secrets, live provider/network calls or unrelated wave7 work.

## Acceptance criteria
- [x] A red regression reproduces the old complete/partial marker leak through the loader and a real consumer path, including repeated reloads and captured notifications.
- [x] Warnings are fixed and bounded, identify the logical source and failure class (invalid JSON versus unreadable file), and never include file excerpts, absolute paths, raw exceptions, stacks, complete or partial user values.
- [x] `warnings: string[]`, source precedence and trust checks are preserved: a bad global layer leaves defaults available; a bad trusted project layer preserves valid global values; valid layers apply; an untrusted project file is never read; missing optional files remain silent; a missing explicit override remains actionable.
- [x] Repeated reloads deduplicate the warning; onboarding health and session-cost consumers surface it without leaking markers; captured notifications carry no marker.

## Failure conditions
Any complete or partial sentinel appears in a warning, deduplication state, notification, health output or cost output; a raw path/exception/stack enters a warning; fallback, precedence, trust or missing-file behavior changes; or changes exceed the bounded R1 files.

## Validation
```sh
node --test .pi/extensions/subagent/test/{orchestrator-delegation,onboarding-health,wave6-session-cost-visibility}.test.ts
```
Manual: in disposable agent/project directories create malformed global/env and trusted-project configs with complete and partial synthetic markers in contents and paths, plus a controlled unreadable file; reproduce the leak before the fix, then assert an actionable warning exists, no marker escapes, repeated reloads deduplicate it, and a capturing fake UI records only safe text. Exercise onboarding health and session-cost consumers, not only a redaction helper.

For any future integrated code change, run separately from this focused proof:
```sh
node tools/branch-base.mjs
node tools/quality-gate.mjs --stage final_gate --no-cache
node --test tools/bench/supplemental/supplemental.test.mjs
```

## Evidence
- **Revision/scope:** checkout at `71a6ce6`, Node `v24.22.2`, uncommitted working-tree changes only (no commits). Changed `.pi/extensions/orchestrator/delegation.ts` and the three focused suites; `delegation-runtime.ts` needed no change because its existing `reloadBaseConfig` forwarding/deduplication path now receives fixed warning strings. Prior docs preserved.
- **Fix:** `readJsonSafe` now separates file read from JSON parse and emits only `${sourceLabel}: unreadable file` or `${sourceLabel}: invalid JSON`; no parser excerpt, path, exception, stack, or user value is interpolated. `warnings: string[]`, source precedence, trust checks, defaults, valid-layer merging, missing-file behavior, and runtime warning dedup are unchanged.
- **Red before fix:** `node --test .pi/extensions/subagent/test/{orchestrator-delegation,onboarding-health,wave6-session-cost-visibility}.test.ts` → exit 1, 220 tests, 215 pass, 5 fail. The five new W7-R1 regressions failed on the old leak: loader warnings exposed complete/partial synthetic markers and parser text; onboarding health output carried `INERT_7F3A`/`PARTIAL_9C2D`; session-cost degraded/details carried the marker; the real FakeHost notification test failed `notification must not expose INERT_7F3A` (captured notifications included both malformed-layer excerpts).
- **Green after fix:** the same focused command → exit 0, 220 tests, 220 pass, 0 fail, 0 skipped, 0 todo. `git diff --check` → exit 0.
- **Coverage:** disposable agent/project directories with synthetic markers in paths and malformed contents; controlled read error via directory at config path; no markers, partial markers, absolute paths, raw exceptions (`EISDIR`), or parser detail in warnings/notifications/health/cost output; bad global leaves defaults; bad trusted project preserves valid global; valid project applies; untrusted project file never read; missing optional files silent; missing explicit override actionable; fixed warning classes include `invalid JSON`/`unreadable file` with logical source labels; repeated `/delegation` reloads notify exactly once per warning; onboarding health and session-cost real extension/details/footer paths surface the safe warning with deduplicated degradation.
- **Limitations:** focused tests only as scoped (no `branch-base`, full quality gate, takeover, or benchmark runs); no live native host, provider, network, credentials, or real user profiles; warning text is the existing `warnings: string[]` interface with fixed class text, not a new diagnostics framework.
