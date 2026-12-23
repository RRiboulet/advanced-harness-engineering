---
id: "12"
status: done
blocked-by: []
---

# 12: Report the Pi built-in compaction fallback

**Parent:** [PR #4 review-fixes specification](../2026-12-22-pr4-review-fixes.md)
**Blocked by:** None (ticket 11 is an independent track)
**Status:** done

## Requirements
Covers **R3** with one compaction owner. Preserve the reviewed runtime selection logic while correcting its stale documentation and test wording. For every present nonobject value and every incomplete, wrong-type, or blank `compaction` object, omit the custom target and warn that **Pi built-in compaction** will be used; the warning must never name `explore`.

An omitted/`undefined` key remains silent, and the reviewed explicit `null` no-override behavior remains unchanged. A valid explicit provider/model pair remains trimmed, warning-free, and the only custom target. Even an explicit `delegation.roles.explore` provider/model must not be selected implicitly when no valid compaction pair exists: the real before-compact hook returns `undefined` and performs no model-registry `find` or `complete` call.

Add table-driven normalization and real-runtime regressions before implementation. Record the stale-warning failures at reviewed SHA `d2b2a0c`; already-correct runtime positive controls must be identified separately rather than artificially forced to fail.

## Owned files
Implementation changes are limited to:
- `.pi/extensions/orchestrator/config.ts`
- `.pi/extensions/orchestrator/index.ts` (stale comment only)
- `.pi/extensions/subagent/test/orchestrator-gate.test.ts`
- `.pi/extensions/subagent/test/orchestrator-compact-snapshot.test.ts`

Local planning files under `docs/specs/`, including this ticket, are coordination records rather than implementation scope. This ticket owns no Jira file.

## Exclusions
Do not redesign compaction providers or roles, change delegation behavior or configuration schema, alter snapshots/gates, introduce a new fallback, or change the reviewed runtime selection logic. Do not edit Jira files, unrelated validation/formatting/tests/documentation, or make network/model-registry calls outside deterministic spies.

## Acceptance criteria
- [x] Table-driven `normalizeGateConfig` cases cover present scalars/arrays and incomplete, missing-field, wrong-type, and blank-string objects; every case omits the custom target and warns accurately that Pi built-in compaction will be used, with no warning naming `explore`.
- [x] An omitted/`undefined` compaction key remains silent, explicit `null` retains its reviewed no-override behavior, and a valid explicit provider/model pair is trimmed, warning-free, unchanged in value, and the only custom target.
- [x] Using the real extension and `host.fire("session_before_compact", ...)`, project config with an explicit `explore` provider/model but no valid compaction pair returns `undefined` and causes zero registry `find`/`complete` calls.
- [x] The valid-explicit-pair positive control still invokes only its configured model; stale `explore` commentary and test-name wording are corrected without changing runtime selection.
- [x] The R3 tests were added first and their reviewed-SHA results were recorded: stale-warning cases fail at `d2b2a0c` because they name `explore`, while already-correct fallback/positive controls are reported separately.
- [x] Both focused compaction suites pass with all pre-existing tests, successful compaction snapshots, and the new R3 regressions.

## Validation
Use offline deterministic `normalizeGateConfig` tables and model-registry spies. Exercise the real extension through `host.fire("session_before_compact", ...)`; do not substitute a mocked normalization result for runtime proof.

Tickets 11 and 12 have **two independent owners**. The coordinator runs `bash .pi/extensions/subagent/test/setup-deps.sh` **exactly once before the parallel track tests**, as shown in ticket 11; this owner must not run setup again. After that single setup, this owner runs exactly:

```sh
node --test .pi/extensions/subagent/test/orchestrator-gate.test.ts \
  .pi/extensions/subagent/test/orchestrator-compact-snapshot.test.ts
```

This suite may run in parallel with ticket 11's Jira suite. Integrated verification belongs exclusively to ticket 13 after both tracks finish.

## Evidence

- Reviewed SHA: `d2b2a0c09f5149d447ccd141d5d4e4a7eefe1c05` (`git rev-parse HEAD`). The coordinator's setup was not repeated.
- **Baseline red/green setup:** before adding regressions, the exact focused command in Validation passed 108/108 tests.
- **Red (tests first, before implementation):** at the same reviewed SHA, the focused command ran 124 tests: 112 passed and 12 failed. Every invalid-compaction table case failed because its warning contained `using explore role model` (`assert.doesNotMatch(warning, /explore/i)`). The new real-runtime explicit-`explore` ignore test already passed with `undefined` and zero registry `find`/`complete` calls; the omitted/`undefined`, explicit-`null`, valid-pair, explicit-pair runtime, and successful-snapshot controls also passed. These already-correct controls were not artificially forced to fail.
- **Green (after implementation):** the focused command passed 124/124 tests. Invalid values now warn `Pi built-in compaction will be used` without naming `explore`; the real hook still ignores an explicit `explore` role, and the valid explicit pair still invokes only `example`/`fast-model`. Only warning text and stale R3 comments/test wording changed; runtime selection logic is unchanged.
- `git diff --check` passed. Integrated verification remains exclusively with ticket 13.
