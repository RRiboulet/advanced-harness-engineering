---
id: "wave6-01"
status: done
blocked-by: []
---

# wave6-01: Read-only provenance and contract projections (S1)

**Parent:** [Wave 6 developer experience planning specification](../2026-12-29-wave-6-developer-experience.md)
**Requirements:** W6-R8 (crosscut; supports R1–R7)
**Blocked by:** None; independent S1 baseline after landed W3 `290a3a0`, W4 `f41b1a8`, W5 `3006b06`
**Status:** done
**Conflict group:** Universal one-writer-per-shared-path across wave6-01–10; S1 owns only new W6 projection/fixture files and must not edit existing shared `presentation/*`, `status.ts`, `inspector.ts`, `widget.ts`, `cards.ts`, `onboarding/*`, `delegation.ts`, `review-findings.ts`, `strict-readiness.ts`, `tools/quality-gate.mjs`, README, route/schema, or upstream W3/W4/W5 files. Dependency edges never grant file ownership; serialize later edits to shared consumers.

## Scope
Define minimal read-only W6 provenance/contract projections and synthetic fixtures for S2–S7: owner/source/scope/revision/freshness input metadata, truthful vocabulary (`fresh`/`executed`, `cached`, `simulated-proposed-hit`/proposal-only, `complete`/`partial`/`unknown`/`truncated`/`not_run`/`cancelled`, `ready`/`not-ready` only from a current matching supported authoritative W3 `StrictReadinessReport`, `unavailable`/`stale`/`unsupported`/`conflict` distinct and never a verdict, `warn`/advisory vs `enforce`, opt-in vs default, guidance vs workflow state), read-only delivery and sanitization rules, and no new stores. Fixtures cover absent/unauthorized, stale, unsupported, conflicting, unknown/partial, and seeded-secret inputs; surfaces consume owner outputs read-only and never render raw untrusted logs/review prose or execute suggested commands. W5 guidance remains guidance, not workflow state/proof; W3/W4/W5 remain authoritative owners.

## Exclusions
No implementation of R1–R7 surfaces in this slice; no new persisted store/schema/verdict/cache/workflow/budget/recovery/preference/task store; no mutation path or auto-execution; no default/flag/route/install promotion; no rewriting upstream contracts or treating W5 guidance as state; no live provider/network/credential evidence.

## Acceptance criteria
- [x] Minimal read-only projection fixtures cover provenance/source/scope/revision/freshness and truthful vocabulary: valid, absent/unauthorized, stale, unsupported, conflicting/contradictory, unknown/partial/truncated, and seeded-secret cases.
- [x] Projection rules show owner/source/freshness where available, redact before display/log/state, never fabricate missing data, and never execute or interpolate raw untrusted content.
- [x] Negative cases reject a verdict from missing/unauthorized/stale/unsupported/conflict inputs, cached/simulated shown fresh/pass, unknown shown as zero, W5 guidance treated as machine-readable state/proof, leaked seeded secrets, and any new store/schema/default/route claim.
- [x] Existing upstream owner contracts remain unchanged; dependency metadata stays acyclic and no later ticket relies on S1 for file permission or promotion.

## Failure conditions
Any unmet criterion or exclusion above fails the ticket.

## Validation
Existing at `3006b06`:
```sh
node --test .pi/extensions/subagent/test/presentation/human-progress.test.ts .pi/extensions/subagent/test/presentation/status.test.ts
node tools/branch-base.mjs
grep -n 'mode: "warn"\|adaptiveGuidance: false' .pi/extensions/orchestrator/delegation.ts
git apply --check docs/specs/fixtures/wave2-13-install-route-candidate/alignment.patch
git status --short && git diff --check
```
Planned W6 fixtures (must be added before claiming S1 done): synthetic provenance/vocabulary/negative fixtures and a focused test run beside the canonical suites; no such W6 fixture exists at `3006b06`.

Manual: inspect every fixture row and rendered projection for owner/source/freshness, truthful labels, redaction, no raw untrusted log/review text or auto-execution, no new store/schema/default/route, and untouched upstream contracts. Record the fixture test command and revision; do not claim implementation of R1–R7.

## Evidence

- **Branch/base:** `feat/wave-6-developer-experience` from `dev` `3006b06` with concurrent Wave6 files preserved; no commits; `node tools/branch-base.mjs` reported `correct` (HEAD is exactly `origin/dev`).
- **Implementation:** added the read-only provenance/contract projection engine in `.pi/extensions/orchestrator/provenance.ts` and kept `.pi/extensions/subagent/presentation/provenance.ts` as its public compatibility re-export through the documented `orchestrator/events.ts` cross-extension boundary: provenance normalization/formatting, W3 strict-readiness classification, verification freshness/completeness projection, unknown-safe metric formatting, guidance-only projection, warn/advisory vs enforce and opt-in vs default normalization, bounded redacted text/hints. W3 readiness classification is the single authoritative projection: `projectReadiness` validates full report proof (required arrays/records, ordered absolute gates, opt-in-only/non-promotion scope, gate/veto consistency, deferred user-acceptance provenance, artifact/profile/command/attestation proof, malformed vs missing vs conflicting proof) before returning `ready`/`not-ready`; `unavailable`/`stale`/`unsupported`/`conflict` are never verdicts and non-verdict provenance freshness is not reported as `fresh`. Conflicting reports are compared by a canonical signature over the whole report, including gates, commands, attestations, artifact/artifactDigest, profile, scope, coverage, progress, findings and limitations. Reuses the shared orchestrator redaction/bounds policy; no new store/schema/route/default/network/credential/auto-execution path; no upstream owner edits.
- **Fixtures:** `.pi/extensions/subagent/test/presentation/provenance.test.ts` covers valid provenance, absent/unauthorized, stale candidate fields, unsupported version/kind/malformed, contradictory/conflicting reports, conflicting reports differing only in proof fields, missing and malformed proof classified `unavailable`/`unsupported` never `ready`, unknown current candidate, unknown/partial/truncated/cancelled/not_run/unavailable, cached vs fresh vs simulated-proposed-hit/proposal-only, seeded SK/GH/URL/Bearer secrets, raw owner log/field non-rendering, guidance-as-guidance, metric unknown-not-zero, hint data-only sanitization, and static absence of store/network/execution imports or schema/route references.
- **Focused checks (revision `3006b06`, no full gate):**
  - `node --test .pi/extensions/subagent/test/presentation/provenance.test.ts` → 11 pass, 0 fail (passed).
  - `node --test .pi/extensions/subagent/test/presentation/provenance.test.ts .pi/extensions/subagent/test/provenance.test.ts .pi/extensions/subagent/test/orchestrator-readiness-presentation.test.ts .pi/extensions/subagent/test/orchestrator-gate.test.ts .pi/extensions/subagent/test/strict-controller.test.ts .pi/extensions/subagent/test/review-continuity.test.ts .pi/extensions/subagent/test/test-discovery.test.ts` → 196 pass, 0 fail (passed).
  - `node --test .pi/extensions/subagent/test/test-discovery.test.ts` → 2 pass, 0 fail (passed; top-level `test/provenance.test.ts` shim imports `./presentation/provenance.test.ts`).
  - `node --input-type=module -e "await import('./.pi/extensions/subagent/presentation/provenance.ts'); console.log('modules-load-ok')"` and `node --check .pi/extensions/subagent/presentation/provenance.ts` → passed (loaded/syntax OK).
  - `git diff --check` → clean (passed).
  - `node --test .pi/extensions/subagent/test/architecture.test.ts` → repository graph currently fails only on concurrent wave6-02 `notifications.ts` -> presentation edges in unowned files; the relocated provenance helper and its `presentation/provenance.ts` boundary re-export introduce no subagent architecture violation (non-owned failure).
  - `node tools/branch-base.mjs` → `correct` (passed).
  - **Integration ownership fix:** moved the shared pure helper into the orchestrator layer and exposed it via `orchestrator/events.ts`; `subagent/presentation/provenance.ts` has no direct cross-extension imports beyond `events.ts`, and the 01/04/05 new-code import audit shows no remaining cross-extension edges. Focused provenance/readiness/session-cost tests still passed (148 pass, 0 fail over the 10-suite integration run); `node tools/subagent-architecture.mjs --json` new violations remain only the two concurrent unowned `notifications.ts` edges.
- **Manual inspection:** every fixture/projection row shows owner/source/freshness where available (or `unknown`), truthful labels, redaction, no raw untrusted logs/review prose or auto-execution, no new store/schema/default/route, and untouched upstream W3/W4/W5 owners. Proof-bearing verdicts require valid current matching W3 report proof; missing/malformed/conflicting proof can never become ready. No R1–R7 surface implementation is claimed by S1.
