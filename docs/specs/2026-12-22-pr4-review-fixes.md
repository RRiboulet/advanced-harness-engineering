# Harden Jira URL validation and compaction fallback reporting

Scope: [PR #4](https://github.com/RRiboulet/advanced-harness-engineering/pull/4), reviewed at SHA [`d2b2a0c`](https://github.com/RRiboulet/advanced-harness-engineering/commit/d2b2a0c09f5149d447ccd141d5d4e4a7eefe1c05).

## Objective
Close three PR #4 review findings without changing valid Jira requests or the explicit compaction opt-in: keep URL credentials out of validation failures, reject every literal query/fragment delimiter before I/O, and make invalid-compaction warnings describe the Pi built-in fallback that actually runs.

## Current behavior
At the reviewed SHA, the focused baseline passes (10 Jira tests, 108 gate/compaction tests, and 154 tests in the combined run including strict ESM loading), but it lacks these regressions.

- **R1:** The `new URL` catch in `.pi/extensions/jira/jira_client.mjs` interpolates the raw base URL into its error. A malformed URL with embedded dummy credentials and a bad port therefore exposes all of them; the Jira tool wrapper copies that message into both visible content and `details.error`.
- **R2:** Validation checks `URL.search` and `URL.hash`, which misses trailing empty `?` and `#` delimiters. Nonempty delimiters are rejected, and validation already precedes token reads and fetch, but empty delimiters can survive and corrupt endpoint construction. Encoded path data and HTTP(S) context paths are not covered by focused regressions.
- **R3:** `.pi/extensions/orchestrator/config.ts` says invalid compaction uses the `explore` role model. The runtime actually selects no custom target and returns `undefined`, allowing Pi built-in compaction to proceed. Omitted compaction is silent and a valid explicit pair works, but no test proves that an explicitly configured `explore` role is ignored.

## Required behavior
1. **R1 — Make base-URL errors safe and actionable.** `requireBaseUrl` must not echo the raw input, embedded username/password, bad port, or other secrets in any thrown validation error. The same guarantee applies to Jira tool `content` and serialized `details`. Retain a clear invalid-base-URL message that tells the caller to set `JIRA_BASE_URL` or pass `baseUrl` as a valid HTTP(S) URL without userinfo, query strings, or fragments. Apply the non-echo rule consistently to malformed URLs and the R2 delimiter failures.
2. **R2 — Reject literal delimiters before any credential or network access.** Inspect the trimmed raw base URL for literal `?` and `#`, including empty trailing delimiters, rather than relying only on parsed `search`/`hash`. Reject them through the safe R1 error path before `readToken` or `fetchImpl`. Preserve percent-encoded path data such as `%3F` and `%23`, and preserve valid HTTP and HTTPS base URLs with context paths when appending `/rest/api/2/<endpoint>`. Existing per-request query parameters remain supported.
3. **R3 — Report the real compaction fallback and never select `explore` implicitly.** For present nonobject values and incomplete, wrong-type, or blank `compaction` objects, omit the custom target and warn that Pi built-in compaction will be used; the warning must never name `explore`. An omitted/`undefined` key remains silent, and existing explicit `null` no-override behavior remains unchanged. A valid explicit provider/model pair remains trimmed, warning-free, and the only custom target. Even an explicit `delegation.roles.explore` provider/model must not trigger custom compaction when no valid compaction pair exists.

## Non-goals
No new Jira tools, schemas, configuration keys, credential handling, network policy, or result fields. No compaction provider/role redesign, delegation behavior change, snapshot/gate change, or new fallback. Do not alter unrelated validation, formatting, tests, or documentation.

## Constraints
- Use offline deterministic tests with dummy secrets, temporary token files, and fetch/model-registry spies; invalid base URLs must cause zero token reads and zero fetches.
- Preserve Jira tool content/details shapes, strict ESM loading, valid request query generation, project trust checks, and existing successful compaction snapshots.
- Keep the two implementation tracks disjoint and limit changes to the files named below. Comment/test-name corrections are allowed only where they currently misstate the R3 behavior.

## Design decisions
- Keep validation centralized in `requireBaseUrl`: check raw literal delimiters, parse with a fixed non-echoing catch message, and use fixed safe messages for other validation failures. Return an accepted base URL without decoding its path escapes so context paths and encoded data survive endpoint construction.
- **Track A — one Jira owner for R1+R2:** `.pi/extensions/jira/jira_client.mjs` and `.pi/extensions/subagent/test/jira.test.ts` only. Share one validation implementation and one test file so R1 and R2 cannot diverge.
- **Track B — one compaction owner for R3:** `.pi/extensions/orchestrator/config.ts`, `.pi/extensions/orchestrator/index.ts` (stale comment only), `.pi/extensions/subagent/test/orchestrator-gate.test.ts`, and `.pi/extensions/subagent/test/orchestrator-compact-snapshot.test.ts`. Keep the reviewed runtime selection logic; correct its stale `explore` documentation and test name while adding proof of behavior.
- After both tracks land, run the integrated command below rather than relying only on track-local suites.

## Test seams
- **Jira client and public tool:** Extend `jira.test.ts` to exercise `createJiraClient`/`jiraRequest` for thrown or rejected errors and `createFakeHost` + `host.callTool` for visible `content` and `details`. Use a nonexistent token path plus a fetch spy to prove validation order. Capture fetch URLs for valid context-path cases; inspect the complete serialized error result for the raw URL and each dummy secret.
- **Compaction normalization:** Extend `orchestrator-gate.test.ts` with table-driven `normalizeGateConfig` cases for scalars/arrays, missing fields, wrong-type fields, and blank strings. Assert the custom target is absent, warnings name Pi built-in compaction and never `explore`, omission is silent, and a valid pair is preserved without warnings.
- **Compaction runtime:** Extend `orchestrator-compact-snapshot.test.ts` using the real extension and `host.fire("session_before_compact", ...)`. Write project config with an explicit `explore` provider/model and no valid compaction pair; assert `undefined` and zero registry `find`/`complete` calls. Retain the valid-explicit-pair test as the positive control and rename its stale `explore` wording.

Add the regressions first and confirm they fail at `d2b2a0c` for the reasons in Current behavior, then implement each track.

## Acceptance criteria
- [ ] **R1:** The malformed dummy-user/dummy-password/bad-port fixture leaks neither the raw URL nor any credential/port sentinel through direct errors, tool content, or details; its error remains actionable.
- [ ] **R2:** Nonempty and empty literal `?`/`#` cases all fail safely before token reads or fetch. Valid HTTP and HTTPS context-path fixtures preserve `%3F`, `%23`, and the exact `/rest/api/2/<endpoint>` suffix; per-request queries still work.
- [ ] **R3:** Every nonobject and incomplete/blank normalization case produces an accurate Pi-built-in warning and no custom target; no warning names `explore`. Omission remains silent and a valid explicit pair remains warning-free and unchanged after trimming.
- [ ] **R3:** With an explicit `explore` role model but no valid compaction pair, the real before-compact hook returns `undefined` and performs no model lookup or completion. The valid explicit compaction positive control still invokes only its configured model.
- [ ] **R1–R3:** All pre-existing focused tests and the new regressions pass in the integrated run, strict ESM loading remains green, and the diff contains only the owned files plus this spec.

## Verification
Run from this spec's checkout root. These commands were checked at `d2b2a0c`: the two track runs passed 10 and 108 tests respectively, and the integrated run passed 154 tests before new regressions were added.

```sh
git rev-parse HEAD
bash .pi/extensions/subagent/test/setup-deps.sh

# Track A: Jira R1+R2
node --test .pi/extensions/subagent/test/jira.test.ts

# Track B: compaction R3
node --test .pi/extensions/subagent/test/orchestrator-gate.test.ts \
  .pi/extensions/subagent/test/orchestrator-compact-snapshot.test.ts

# Integrated verification after both tracks
node --test .pi/extensions/subagent/test/jira.test.ts \
  .pi/extensions/subagent/test/orchestrator-gate.test.ts \
  .pi/extensions/subagent/test/orchestrator-compact-snapshot.test.ts \
  .pi/extensions/subagent/test/extension-load.test.ts

git diff --check
git status --short
```

## Open assumptions
None. R3 preserves the reviewed convention that explicit `null` means no custom override; no configuration-schema change is assumed.
