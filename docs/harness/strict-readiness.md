# Opt-in strict readiness controller (Wave 3)

`runStrictChange` in `.pi/extensions/orchestrator/strict-controller.ts` is the
single opt-in entry that connects W3-R1–R6. It is **explicitly opt-in** and
changes no defaults: delegation stays `mode: "warn"` and
`adaptiveGuidance: false`. The strict path grants neither release approval nor
default promotion, and it makes no live provider calls.

## Trusted inputs

A trusted external caller supplies exactly four fixed inputs plus local storage:

1. **Fixed policy profile** — `{ name: "strict", policyVersion, policyDigest }`.
   The controller binds the caller's policy digest **and** the verifier config
   digest into one bound policy digest used for candidate identity, reviewer
   provenance, evidence, and attestations.
2. **Fixed named-check config** — the `StrictVerifierConfig` consumed by
   `validateStrictVerifierConfig`/`createStrictVerifier`. Only declared check
   names can run; argv, cwd, timeout, output bound, and expected test counts are
   fixed in the config.
3. **Explicit user-authorized budget** — `StrictBudget` from
   `strict-progress.ts` (`authorizedBy: "user"`, `authorizationId`, token/time/
   worker/stall budgets). Missing or fabricated authority fails closed.
4. **Independent reviewer adapter** — a `reviewer` or `security-reviewer` with
   `independent: true` and a `review(context)` function. The adapter receives a
   read-only `StrictReviewContext` (candidate identity, checks, bounded
   attestations, and `requestNamedCheck(name)` for declared checks only). It
   never receives a shell, arbitrary command execution, credentials, or write
   access to the candidate. A report, not a verdict, comes back: closure,
   acceptance, safety, and readiness are derived by the controller.

The caller cannot pass precomputed acceptance/safety/closure/verdict/pass JSON:
unknown top-level option fields are rejected, adapter results may only contain
`report`, `usage`, and completeness flags, and `priorFindings` are always
reopened on the current candidate (any caller-supplied `fixed`/closure metadata
is ignored).

## One-shot invocation

```js
// Run from the repository root (Node 24 strips TypeScript types).
import { runStrictChange } from "./.pi/extensions/orchestrator/strict-controller.ts";

const result = await runStrictChange({
  sourceRepo: "/path/to/target-repo",
  base: "origin/dev", // recorded base revision
  profile: {
    name: "strict",
    policyVersion: "strict-policy/v1",
    policyDigest: "sha256-of-your-fixed-policy",
  },
  checks: {
    version: 1,
    checks: {
      focused: {
        executable: "node",
        args: ["--test", "focused.test.mjs"],
        cwd: ".",
        timeoutMs: 30_000,
        maxOutputBytes: 65_536,
        expectedTests: 2,
      },
    },
  },
  budget: {
    authorizedBy: "user",
    authorizationId: "user-approved-run-1",
    softTargetTokens: 50_000,
    timeBudgetMs: 300_000,
    workerBudget: 4,
    stallBudgetMs: 120_000,
  },
  storeDir: "/home/user/.local/share/strict-evidence", // trusted 0700 write-once store
  workRoot: "/tmp/strict-work", // disposable materialization root
  reviewer: {
    reviewer: "independent-reviewer/fixture",
    role: "reviewer", // or "security-reviewer"
    provider: "fixture",
    model: "review-model",
    independent: true,
    review: async (context) => {
      // context.attestations holds bounded redacted attestations for declared checks.
      // context.requestNamedCheck("focused") is allowed; undeclared names reject.
      return {
        report: {
          status: "ok",
          summary: "reviewed exact candidate",
          findings: [], // ReviewFindings contract (id/severity/evidence/revision/disposition)
        },
        usage: {
          input: 500,
          output: 200,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 700,
          cost: 0.02,
          turns: 1,
          workers: 1,
          incomplete: false,
        },
        reportComplete: true,
      };
    },
  },
});

console.log(result.text);
if (!result.report.ready) process.exitCode = 1;
```

`storeDir` must be a private user-owned directory (0700); the evidence store is
write-once and refuses overwrite. An existing identical artifact may be reused,
but a conflicting artifact for the same candidate is quarantined, never
repaired or overwritten.

## Flow (R1–R6)

1. **R1 candidate identity** — `captureCandidate` binds base/HEAD, index/staged
   state, tracked diffs, untracked bytes/modes/symlinks, deletions, and the
   bound policy+verifier config digest. The current identity is rechecked
   before review dispatch, immediately after review, and after replay before
   the report; any mutation invalidates closures and vetoes the report.
2. **R2 controlled verifier** — only declared check names run through
   `createStrictVerifier` in a disposable materialized candidate with the fixed
   minimal environment. The reviewer receives attestations and can request only
   declared names. Non-pass statuses (`timed-out`, `truncated`, `unavailable`,
   `weak-command`, `inconclusive`, non-zero exit, missing/mismatched tests) are
   `unverified`, never `passed`.
3. **R3 immutable evidence** — one write-once artifact records the candidate
   snapshot, file hashes/modes/symlinks/deletions, command specs, versions,
   environment digest, load observations, and verdicts. `replayEvidenceArtifact`
   re-materializes it in a clean disposable checkout and re-runs the declared
   checks through the controlled verifier before the report. Sanitized
   diagnostics (`createDiagnosticArtifact`) are separate, bounded, redacted, and
   never a replay source.
4. **R4 budgets/progress** — every stage emits bounded redacted milestones.
   A preflight reservation covers the run; unknown/partial reviewer usage stays
   `unknown` (never zero), stops further starts, and vetoes readiness. A
   request/usage/worker/time/stall stop records reason, unrun work, and
   `countsAsPassingReview: false`, and preserves findings. No arbitrary
   wall-clock review timeout kills or clears a review.
5. **R5 veto-first readiness** — `evaluateStrictReadiness` orders gates:
   correctness/acceptance, safety/policy ceilings, independent review + exact
   closure, verification proof (+ replay), then efficiency eligibility only
   after every absolute gate passes. Readiness is reported separately from
   release approval (`approved: false`) and default promotion
   (`granted: false`, `defaultMode: "warn"`, `adaptiveGuidance: false`).
6. **R6 verified cost** — `result.cost` is `summarizeVerifiedCost(benchCells,
   report)` over existing offline bench cells only. Vetoed readiness suppresses
   rankings; acceptance/verified status and per-accepted-verified-change metrics
   remain acceptance-first, with unknown/mixed/partial cells preserved and
   excluded from same-model comparisons as documented in `tools/bench/`.

## Stop and resume

Stop records are returned in `result.modelStop` and `result.progressState`. If
`stateDir` is supplied, the controller also writes private `model-stop.json` and
`ledger.json` there. Resume only through the explicit one-shot path with the
unchanged budget and same candidate:

```js
const resumed = await runStrictChange({
  ...options,
  state: firstResult.modelStop, // or read stateDir/model-stop.json
  resume: true,
});
```

A restored state bound to a different candidate fails closed. Unknown committed
usage still blocks new reservations after resume; raising a budget on restore is
rejected by the progress ledger.

## Bubblewrap requirement

Controlled verification requires `bwrap` with the fixed mount/namespace
profile. If it is missing or refuses setup, every attestation is
`unverified/isolation-unavailable` (`isolation.available: false`), the safety
and verification gates veto, and no isolation claim is made. Tests never fake
bubblewrap: host-isolated tests skip with an explicit reason when unavailable,
and the missing-isolation veto path is always covered.

## R7 final-security pilot handoff

The next pilot slices can use this entry directly:

- Run an **earlier revision** with the independent adapter returning `SR-001`
  P2 open and `SR-002` P3 open: report is `not ready` with
  `blocking-finding-open` vetoes and `SR-002` visible as non-blocking P3.
- On the **exact final candidate**, seed `priorFindings` with the earlier open
  `SR-001`/`SR-002` (closures are reopened) and have the independent adapter
  re-review the final candidate, returning `SR-001` `fixed` with exact-candidate
  supporting evidence and `SR-002` still open P3. The controller requires the
  fresh pinned independent reviewer for closure, runs the remediation checks
  through the controlled verifier, replays the retained artifact, and reports
  `ready` with `SR-002` listed under `unresolvedP3`.
- An automated check pass without that independent closure remains `not ready`.
  Store the authoritative artifact for patch/replay; sanitized diagnostics
  (or redacted historical diffs) must never source a replay. Historical
  wave21-08 evidence stays unchanged and blocked.

The integration test file
`.pi/extensions/subagent/test/strict-controller.test.ts` is the executable
example of adapter shape, offline real verification (or explicit bubblewrap
skip), veto paths, mutation/replay invalidation, stop/resume, and prior-finding
reopening.
