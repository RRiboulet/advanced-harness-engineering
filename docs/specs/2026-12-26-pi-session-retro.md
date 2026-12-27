# Prevent recurring Pi session failures

## Objective and approved scope

Make ordinary inspection and delegation reliable without weakening authorization, protect files and unrelated processes, and ensure that successful reviews and gates account for all prior findings and required checks. All three waves below were approved after the December 21–26 retrospective. R numbers retain the original proposal IDs, not execution order.

This supplements the [PR #44 remediation](2026-12-26-pr44-review-remediation.md), [capability contract](2026-12-22-unified-capability-execution-and-context-architecture.md) and [gate receipt contract](2026-12-25-quality-gate-receipt-integrity.md). Coordinate changes with the [subagent refactor](2026-12-26-subagent-extension-refactor.md): apply behavioral changes to the current owner, separately from behavior-preserving moves.

## Current behavior and evidence

- Ten parent sessions were sampled, one still running. During the retro itself, a read-only source search and Git history request received `workflow:user-only-skill:arena:v1` although only retro was active. Earlier sessions recorded missing-description errors on role requests and a rejected user request for `grok4.7`.
- The December 25 review reproduced two installer races. `scripts/install.sh` still uses ordinary `mv` in `swap_into_place` and removes the `mktemp -d` directory before `cp -R`. The December 26 remediation covered other installer failures but did not account for both races.
- `armKillGraceTimer` in `.pi/extensions/subagent/rpc-supervisor.ts` checks group liveness before signaling the numeric group. Reuse is a risk identified by inspection, not an observed unrelated process death.
- A stale host RTK path prevented live delegation despite passing tests. Later delegation succeeded. A read-only worker summary also credited a concurrent ticket edit to that worker; actual authorship is unproven. The local TDD skill contained only `kept` until restored; no writer was identified.
- `.agent/quality.yaml` gives the installer and subagent suites separate 240-second budgets. Sessions reported a 240-second timeout and totals of 2,307 and 2,365. Different suite coverage may explain those totals; neither a counting defect nor a specific timeout owner is established.

## Acceptance and verification conventions

For each guardrail record the failing prior behavior or a minimal broken fixture, then the passing result with the fault removed. Use controlled interleavings, temporary checkouts and synthetic identities. If a historical symptom no longer reproduces, identify the existing protection and demonstrate that its test detects a deliberate fixture fault rather than inventing a production change.

Verification commands from the repository root:

- **Policy:** `node --test .pi/extensions/subagent/test/uce-09-*.test.ts .pi/extensions/subagent/test/uce-12-*.test.ts .pi/extensions/subagent/test/orchestrator-delegation*.test.ts`
- **Installer:** `bash scripts/test.sh` in a disposable checkout with isolated home and destinations.
- **Extensions:** `node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts`
- **Gate:** `node --test tools/quality-gate.test.mjs`, then `node tools/quality-gate.mjs --stage final_gate --no-cache` and a cache-enabled repeat.

## Wave 1 — Protect live work

### R1 — Scope workflow denials to actual skill access

**Accept:** With only retro active, otherwise permitted source searches, `git log` and test inventory requests must not be classified as arena access. A denial must not poison the next unrelated request. Actual unauthorized user-only skill access remains denied, including indirect requests. Do not exempt shell commands wholesale.

**Verify — Policy:** Replay the original composite inspection and isolated commands through direct and codemode dispatch. Contrast an authorized active skill, a locked skill, and unrelated text mentioning its name. Assert decision, reason and whether execution occurred.

### R2 — Replace the exact installer destination

**Accept:** If a directory appears at the destination during publication, never treat a move inside that directory as success. Leave the unexpected entry intact, retain the previous installation at its original or reported recovery path, and exit nonzero. Apply exact-target semantics to skill copies, links, rollback and instruction publication.

**Verify — Installer:** Interpose a destination change immediately before publication and again during rollback. Check status, previous bytes, recovery location, absence of nested stages and successful normal refresh.

### R3 — Keep copy staging exclusive

**Accept:** Retain private staging ownership through copy and marker creation. Do not release and reuse a temporary pathname or publish a substituted link. Failure must not modify an outside destination or discard the live installation.

**Verify — Installer:** Exercise the former release/recreate window with a controlled temporary fixture. Check external sentinel bytes and absence of external marker, previous install integrity on failure, and executable bits on success.

### R4 — Require ownership for delayed termination

**Accept:** A numeric group alone is insufficient authority after the grace period. Do not signal a replacement group or an identity whose ownership cannot be established. Preserve cleanup of verified descendants after leader exit and the existing successful-interrupt contract. Surface incomplete cleanup rather than claiming success.

**Verify — Extensions:** Inject identity changes between termination and timer expiry; capture signal calls without signaling real unrelated processes. Cover cancellation, failed interrupt, turn limit and exit. Exercise owned descendants and an unrelated sentinel in isolated integration tests.

### R5 — Recover from stale optional worker extensions

**Accept:** Removing standalone RTK while retaining bundled RTK must not prevent a new worker from starting or register the handler twice. Identify the stale optional entry in diagnostics. Missing required extensions, unknown dependencies and authorization failures must not be silently ignored.

**Verify — Extensions:** Launch from temporary agent directories with standalone, bundled, duplicate and removed optional paths. Observe initialization, handler count and completion; a missing required policy extension must block launch. Reuse this fixture in R10.

## Wave 2 — Correct delegation and attribution

### R6 — Validate skill references at the correct boundary

**Accept:** Valid reviewer and explore requests using configured role defaults work individually and in a task plan without supplying skill descriptions. A malformed explicit skill reference identifies the offending input and starts no unauthorized worker. Preserve user-only restrictions.

**Verify — Policy and Extensions:** Replay the December 26 role-only requests at dispatch and worker preparation. Compare valid defaults, valid explicit references, invalid metadata and locked skills.

### R7 — Honor explicit model selection only within its scope

**Accept:** When the user explicitly names an unambiguous configured model for the reviewer, resolve that choice for the authorized request without changing persistent defaults. Reject ambiguous or unauthorized overrides. A provider quota failure is not authorization for a different model.

**Verify — Policy:** Compare `use grok4.7 for reviewer for now` against the configured model in a fixture, an ambiguous alias, a model named only by an agent, an unrelated role and a subsequent ordinary request. Assert the selected provider/model or actionable refusal.

### R12 — Attribute activity to the worker that performed it

**Accept:** Worker summaries must not infer edit ownership from shared working-tree changes or text read from another session. Report unattributed changes as unknown rather than assigning them to a reader.

**Verify — Extensions:** Interleave two workers reading and editing the same ticket. Include a transcript containing edit text. Check live activity, final summary and restored run state against worker-specific events.

### R8 — Detect installer test mutations of source skills

**Accept:** Isolate writable fixtures from source skills. Compare pre/post source paths, bytes, modes and link targets, including on test failure. Report drift and fail without restoring over user edits. A pre-existing dirty tree alone is not a mutation.

**Verify — Installer:** In a disposable checkout, start with a modified skill, run normally, then deliberately replace a fixture source with `kept` during a failing run. Confirm detection and non-destructive reporting. This does not assign blame for the historical overwrite.

## Wave 3 — Make verification durable

### R9 — Carry findings across reviews

**Accept:** Within the same change, a later passing review cannot erase an earlier finding. Each finding needs a stable identifier, original evidence and revision, severity, disposition and supporting evidence. Unresolved blockers prevent settlement. Require explicit user acceptance for deferred risk; record why a finding was disproved or which verification demonstrates a fix. Do not require an extra review merely to preserve history.

**Verify — Extensions:** Replay two reviews of one change where the second omits R2–R4. Confirm settlement remains blocked across restart and a new head until findings are accounted for. Exercise duplicate delivery, invalidated fix evidence and a separate unrelated change.

### R10 — Exercise real worker startup in the final gate

**Accept:** The final gate and corresponding CI checks run an isolated real Pi worker through registration, RPC request, response and teardown, including R5's removed-path case. Use deterministic local responses without external credentials or paid inference. Missing prerequisites, startup failure, timeout or leaked workers cannot count as success.

**Verify — Gate and Extensions:** Observe a fresh smoke result, then break a required fixture dependency and verify nonzero gate status and cleanup. Restore it and confirm success. Check CI parity and that no host configuration changed.

### R11 — Report complete results within explicit deadlines

**Accept:** Distinguish wrapper expiry from per-suite timeout. Identify each required step, execution or cache status, duration, outcome and available counts. Separate executed totals from cached or unknown counts. Never count a suite twice or present partial output as a complete pass. Keep bounded deadlines and retain failed-step diagnostics.

**Verify — Gate:** Use fixtures for mixed shell/Node results, cache hits, truncated output, failure and both timeout boundaries. Reconcile reported totals with raw suite results. Run a fresh full gate under the documented host-load conditions and a cached repeat; record budgets and elapsed times rather than assuming the two historical totals must match.

## Interfaces, constraints and non-goals

- Preserve existing CLI, tool schemas, role defaults, skill locks and required policy loading. Keep diagnostics free of credentials and raw private transcripts. Use existing review persistence where possible; distinguish older records lacking evidence from verified clean results.
- Review identity follows a change across revisions, not a single commit or a globally shared session. Gate evidence remains tied to the exact inputs tested. A review disposition is not a substitute for a passing quality receipt.
- Do not change providers, install host software, change the existing refactor's architectural scope, reopen fixed todo/checkpoint work or weaken tests to meet time limits. No ticket creation, implementation or deployment is part of this document.

## Open risks and decisions

The approved outcomes are fixed. Implementation must establish the actual source of stale paths, rejection and attribution errors before changing policy. Process identity support differs by platform; document unsupported guarantees rather than testing against real unrelated groups. Concurrent work can invalidate source snapshots, so run mutation checks in isolation. If a platform cannot meet a safety criterion, return for a scope decision rather than relaxing it silently.

## Implementation checkpoint (2026-12-27)

R1–R12 are implemented on draft PR branch `fix/pi-reliability-and-subagent-refactor`, based on `origin/dev` at `d6ea6ca106517fd7d0fabf7b7663773eef223ec6`. The branch also carries the concurrent subagent refactor through SUB-10; continue that work from [its checkpoint](2026-12-26-subagent-extension-refactor.md), not from an older checkout.

Post-review corrections cover untrusted direct-bypass flags, negated and unverified model selection, installer instruction identity before validation, private staging ownership from creation, fresh-review versus replay finding reopening, quote-aware shell attribution, incomplete descendant cleanup warnings, and scoped takeover delivery. The latest scoped regression command (`takeover-scoped-delivery`, `retro-07`, `retro-04`, `review-continuity`) passed 49/49. Earlier focused runs showed 393/393 across installer, review, lifecycle, delegation, startup and gate suites; those runs predate the latest fixes and must not be cited as integrated evidence.

A new session can resume from [retro-13](tickets/2026-12-26-pi-session-retro-13-integration-closeout.md). The branch base and diff are clean, but full fresh/cached quality gates and final delta re-review remain outstanding; do not treat focused green tests or this draft as completed verification.
