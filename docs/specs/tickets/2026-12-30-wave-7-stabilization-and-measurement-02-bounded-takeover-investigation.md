---
id: "wave7-02"
status: blocked
blocked-by: ["wave7-01"]
---

# wave7-02: Diagnose takeover delivery failures under bounded investigation (W7-R2)

**Parent:** [Wave 7 stabilization and measurement specification](../2026-12-30-wave-7-stabilization-and-measurement.md)
**Requirements:** W7-R2
**Blocked by:** wave7-01
**Status:** blocked
**External conditions:** None; requires a recorded revision, a conforming host load and the available test runner. No live takeover, native host matrix, route approval or live spend is required.
**Conflict group:** `.pi/extensions/subagent/test/takeover-scoped-delivery.test.ts`, the existing runner's diagnostic capture/aggregation paths and `tools/shadow-verification.mjs` are one-owner-at-a-time; after wave7-01, work in parallel with wave7-03 on disjoint files. Keep the measured runs isolated from other test loads and timed benchmarks. This ticket owns the investigation record and only a minimal fix at a confirmed boundary.

## Scope
Investigate the intermittent `takeover-scoped-delivery.test.ts` failure recorded by [wave6-10](2026-12-29-wave-6-developer-experience-10-integrated-offline-proof-rollback.md) at `51da012` (7/8 in the shadow full lane, truncated diagnostics lost the assertion; later and isolated runs passed). Predeclare revision, Node version, test order, concurrency, host load and time limit, then compare at most three isolated invocations and one normal integrated invocation under the [host-load rules](../../harness/testing.md). Stop at the first failure or timeout. Use isolated fixtures and the existing runner, not live worker takeovers. Preserve the failing test name, sanitized assertion, relevant stack and ordering, exit, count and truncation status before any aggregation; if the assertion is unavailable, mark the evidence incomplete. Never discard a failed run in favor of a later pass.

## Exclusions
No more than three isolated invocations or one integrated invocation; no timeout extension, assertion weakening, automatic retries or retry-to-green; no live worker takeover, provider/network call, real profile or credential; no diagnostic framework or aggregation rewrite; no claiming a fix from a later pass or an unresolved record; no changes to consent or delivery scope; no unrelated wave7 work.

## Acceptance criteria
- [ ] The investigation predeclaration is recorded before any invocation: pinned revision, Node version, test order, concurrency, host load and time limit.
- [ ] At most three isolated invocations and one normal integrated invocation are made; the first failure or timeout stops the bounded series and is preserved.
- [ ] Before aggregation, failing evidence records test name, sanitized assertion, relevant stack and ordering, exit, count and truncation status; an unavailable assertion is marked incomplete; no failed run is discarded for a later pass.
- [ ] The integrated comparison uses the full lane via `node tools/shadow-verification.mjs --stage final_gate --json`, which alone decides the run; diagnostic capture is checked with a deliberately failing disposable fixture including long output and an inert sentinel: failure stays nonzero and the marker stays private.
- [ ] If a cause is confirmed: add a deterministic failing regression at the affected boundary, make a minimal correction, and record a passing replay with unchanged consent and delivery scope. Otherwise report **unresolved** with attempted bounds, observations and the next probe; the ticket is an investigation record only, not a fix.

## Failure conditions
Exceeding the invocation bounds; extending timeouts or weakening assertions to obtain green; adding automatic retries; claiming a cause/fix from an isolated pass, later pass or green gate; discarding a failed run; treating missing/truncated evidence as complete; running live takeovers or touching real profiles; changing consent or delivery scope; or leaving the unresolved-versus-fix distinction ambiguous.

## Validation
```sh
node --test .pi/extensions/subagent/test/takeover-scoped-delivery.test.ts
node tools/shadow-verification.mjs --stage final_gate --json
```
Manual: record the predeclaration and host load before the first invocation; check the host-load rule in `docs/harness/testing.md`; stop at the first failure or timeout and capture the failing test name, sanitized assertion, relevant stack, ordering, exit, count and truncation before aggregating. Validate diagnostic capture with a deliberately failing disposable fixture containing long output and an inert sentinel; confirm the exit remains nonzero and the sentinel never appears. Record the bounded attempt log and distinguish an unresolved investigation record from a confirmed fix.

Only if a minimal fix changes integrated code, run the post-fix gate separately; it cannot replace the regression or the preserved failure evidence:
```sh
node tools/branch-base.mjs
node tools/quality-gate.mjs --stage final_gate --no-cache
node --test tools/bench/supplemental/supplemental.test.mjs
```

## Evidence
Pending measured runs. Historical observation from the parent spec: [wave6-10](2026-12-29-wave-6-developer-experience-10-integrated-offline-proof-rollback.md) recorded 7/8 in `takeover-scoped-delivery.test.ts` during the shadow full lane at `51da012` with truncated diagnostics; a later run passed and one isolated run at `71a6ce6` passed 8/8. Neither establishes a cause or a fix. Measured takeover invocations were deliberately not run in this delegated diagnostic-capture slice; the predeclaration and attempt log remain pending below.

### Diagnostic capture fixture proof (pre-measured; no takeover execution)

- **Revision/scope:** checkout at `71a6ce6` plus uncommitted working-tree changes (no commits). Changed only `tools/shadow-reporter.mjs`, `tools/shadow-verification.mjs`, `tools/run-subagent-tests.test.mjs`, and this ticket. Existing counts pipe payload/schema, launcher (`tools/run-subagent-tests.mjs` unchanged from HEAD), aggregation/summary paths, consent/runtime, policy, verdict/exit logic, and shadow JSON report schema were not changed.
- **Reporter diagnostic:** the opt-in `node --test` reporter leaves the existing fd 3 `test:summary` count stream untouched. After the event stream ends, it emits at most one fixed-template sanitized line to stderr (fd 2): `[subagent-test-failure] v=2 order=1 file_ref=<16-hex-sha256> test_ref=<16-hex-sha256|none> test=<declaration-line>:<column> code=<allowlisted|none> operator=<allowlisted|none> frames=<same-source line:column list|none>`. It captures only the first leaf `test:fail` event, hashes the repo-relative source path and actual runtime test name with Node built-in SHA-256 truncated to 16 hex characters, whitelists `ERR_ASSERTION` and a closed assertion-operator set, filters stack frames to actual same-source frame numbers, and never emits raw file paths, test names, error messages, actual/expected values, raw stdout/stderr, sensitive values, or absolute paths. Missing metadata or an unknown assertion becomes `none`; the line is bounded to 512 bytes and failure extraction is exception-protected so malformed events cannot break the count stream. Regular (non-capture) launcher runs do not load the reporter.
- **Shadow CLI visibility:** `tools/shadow-verification.mjs` adds no report JSON fields, reads no source files, and has no hardcoded test basename. On an actual full-gate failure only, its CLI treats failing launcher step stderr as untrusted hints, strictly validates the fixed v=2 template (hex reference shapes, numeric bounds, allowlisted assertion code/operator), and reconstructs one safe stderr line `[shadow-launcher-diagnostic] complete=false reason=<fixed-token> ...` (<=800 bytes). It never emits `complete=true`, raw paths, test names, step names, marker text, or source-derived text. A single well-formed hint is still `complete=false reason=untrusted-hint`; malformed, missing, multiple/spoofed, `stderrTruncated`, missing test reference, or unavailable assertion evidence is emitted as `complete=false` with a fixed reason. Diagnostic output has no policy/verdict/exit-status impact.
- **Offline source lookup example:** reference IDs are unkeyed deterministic SHA-256 prefixes for correlation only, not authentication. From the repository root, compute the expected values offline with Node's built-in crypto and compare them with the emitted `file_ref`/`test_ref` values:
  ```sh
  node -e 'const { createHash } = require("node:crypto"); const id = (value) => createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16); console.log(id(".pi/extensions/subagent/test/runtime/foo.test.ts"), id("actual runtime test name"))'
  ```
  Use the repo-relative source path and the exact runtime test name; generated or dynamically constructed names must be reproduced to match.
- **Red before code:** prior working slice had no reporter/CLI diagnostic path matching this design; focused tests for the reporter line, CLI stderr visibility, spoof rejection, and truncation/assertion-unavailable incompleteness fail before these minimal changes.
- **Green after code:** `node --test --test-name-pattern="shadow reporter|shadow CLI reports|shadow failure diagnostic validator" tools/run-subagent-tests.test.mjs` -> exit 0, 5 pass / 0 fail. `node --test tools/shadow-verification.test.mjs` -> exit 0, 17 pass / 0 fail. `node --check tools/shadow-reporter.mjs && node --check tools/shadow-verification.mjs && node --check tools/run-subagent-tests.test.mjs` -> exit 0.
- **Fixture proof (disposable only, Node `v24.22.2`):** a noisy failing isolated synthetic repo at generic `.pi/extensions/subagent/test/runtime/generic-noisy-failure.test.ts` (not the takeover basename) wrote >150KB of noise plus inert sentinel `INERT_7F3A`, a test name containing the sentinel, spoofed stderr marker/assertion metadata lines containing the sentinel and traversal/absolute paths, and an assertion message/value containing the sentinel. Actual CLI `node tools/shadow-verification.mjs --cwd <fixture> --stage wave4 --keep-going --json` exited 1, kept the shadow report schema unchanged and sentinel/test-name-free, and emitted one validated `[shadow-launcher-diagnostic]` stderr line with `complete=false reason=untrusted-hint`, matching deterministic `file_ref`/`test_ref` SHA-256 prefixes for the relative source and actual runtime test name, `order=1`, declaration position, `ERR_ASSERTION/strictEqual`, and same-source frames; sentinel, raw file/test names, spoofed metadata, and absolute fixture path did not appear in the diagnostic stderr or JSON report. Validator fixtures for malformed/missing/multiple/truncated/no-assertion inputs produced `complete=false` with fixed reasons and no raw echoes, and a raw thrown error produced reporter `code=none operator=none`.
- **Reproduction for ensuing measured runs (not run here):** `node --test tools/run-subagent-tests.test.mjs` exercises the disposable fixtures. For captured launcher runs use the existing private fd path (map socket/FIFO to `SHADOW_LAUNCHER_CAPTURE_FD=3`, as `runCliCapture` and quality-gate `captureLauncher` do); the launcher capture payload remains unchanged and the reporter diagnostic is the final stderr line. Isolated `node --test .pi/extensions/subagent/test/takeover-scoped-delivery.test.ts` does not load the opt-in reporter, so its own failure output must be preserved directly with the same sanitization policy.
- **Limitations/next probe:** this slice did not run measured takeover invocations, the real full gate, live takeovers, network/provider calls, benchmarks, or commits. The predeclaration and bounded attempt log remain pending below. The CLI diagnostic only covers launcher-step failures where `run-subagent-tests.mjs` runs with the opt-in shadow capture reporter; stderr hints are unauthenticated and never complete, offline lookup depends on reproducing the exact runtime test name, and broader plan-aware identification plus a determined root cause remain open. If the integrated shadow JSON remains the only retained artifact, stderr must still be captured separately before any aggregation or truncation.
