---
id: "retro-11"
status: done
blocked-by: []
---

# retro-11: Report complete results within explicit deadlines

**Parent:** [Prevent recurring Pi session failures](../2026-12-26-pi-session-retro.md)
**Requirements:** R11
**Blocked by:** None
**Status:** done

## Scope

Trace timeout boundaries in `tools/quality-gate.mjs` and its caller. Test receipt-aware summaries in `tools/quality-gate.test.mjs` against known fixture totals.

## Exclusions

No weakening receipt integrity, dropping checks or assuming historical totals must be identical.

## Acceptance criteria

- [x] Distinguish wrapper expiry from per-suite timeout.
- [x] Identify each required step, execution or cache status, duration, outcome and available counts.
- [x] Separate executed totals from cached or unknown counts.
- [x] Never count a suite twice or present partial output as a complete pass.
- [x] Keep bounded deadlines and retain failed-step diagnostics.

## Validation

1. Show the prior failure or a minimal broken fixture before accepting the guardrail.
2. Use fixtures for mixed shell/Node results, cache hits, truncated output, failure and both timeout boundaries. Reconcile reported totals with raw suite results. Run a fresh full gate under the documented host-load conditions and a cached repeat; record budgets and elapsed times rather than assuming the two historical totals must match.
3. Remove the fault and record the passing result. Run `node --test tools/quality-gate.test.mjs`, then `node tools/quality-gate.mjs --stage final_gate --no-cache` and a cache-enabled repeat.

## Evidence

- Initial focused run: `node --test tools/quality-gate.test.mjs` -> 45 tests, 43 passed, 2 failed (`retro-11: mixed shell/Node/cached results...` at `node.countsStatus === "unknown"`; `retro-11: failed and unrun steps...` exited 0 instead of 1). Both failures came from the outer test runner's `NODE_TEST_CONTEXT=child-v8` leaking into the spawned gate CLI and nested `node --test` fixtures, which Node skipped with exit 0 and no counts.
- Fix in `tools/quality-gate.mjs`: effective command environments now drop Node's internal `NODE_TEST_CONTEXT` marker for both check execution and receipt command-hash identity, so nested test checks actually run while cache identity remains consistent.
- Post-fix focused run: `node --test tools/quality-gate.test.mjs` -> 45 tests, 45 passed, 0 failed (39.8s). This covers mixed shell/Node/cached per-step status, duration, outcome and counts; duplicate step references resolved once; cached counts separated from executed totals; failed/unrun diagnostics; truncated output flagged incomplete; per-suite and wrapper timeout boundaries with bounded elapsed times; and existing receipt integrity cases.
- `node --check tools/quality-gate.mjs` passed. Full fresh/cached final-gate runs were not executed in this delegated slice, per task instruction.
