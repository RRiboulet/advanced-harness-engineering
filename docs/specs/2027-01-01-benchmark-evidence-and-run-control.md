# Benchmark evidence and run control after V3

**Status:** Proposed, offline first. No live authorization, tickets, implementation, default change or roadmap status change. P0/P1 below order this work, not the roadmap initiatives.

[Roadmap: BENCH-01–03](../../ROADMAP.md#measurement-p1) · [Vision](../strategy/vision.md) · [Wave 7: W7-R6](2026-12-30-wave-7-stabilization-and-measurement.md) · [Runner contract](../../tools/bench/README.md)

## Objective and scope

Answer three questions reliably: **Which checks failed? Can an independent reviewer reproduce the graded change? What did the whole attempt cost?** Then enable a controlled comparison of skills without orchestration, and let an operator stop between task groups without editing a launcher.

**Agreed scope:** P0 preserves exact private evidence, complete check outcomes and trustworthy worker accounting. P1 separates token categories, adds operator pause/continuation, and isolates the effect of skills. Keep the remaining V3 tasks paused. This is a follow-up to W7-R6, not an amendment to its historical three-arm pilot or approval to expand it.

**Proposed design:** Extend the existing runner, grader, ledger and report readers rather than add another execution service. The runner owns capture and publication, the isolated grader owns check observations, the accounting reader reconciles worker evidence, and the authorization ledger owns spend and progress. A redacted diff cannot simultaneously serve as a byte-exact archive. Store the two separately rather than weakening redaction. Proposed interface names and policy choices below are not yet approved.

## Evidence and current behavior

- V3 display redaction used the same fixture tree `07ec85fe6129dd807ea7172a23c71067ffbf79e9` at harness revision `16a6a4d`. Each arm passed 7/9. The original tails named passes 6–9, not both failures. Candidate's verified production source reproduced failures 2 and 5; **the other two failure pairs are unknown**. Sanitization changed new-file hashes in all three stored patches, including production code for Vanilla and Current. Do not repair or regrade those records.
- `tools/bench/run.mjs` captures a redacted worktree diff, compares candidate digests and keeps `output.slice(-2000)` in `runCheck`. A stable digest across grading does not prove that the saved patch can reproduce the tree. The actual delivered prompt also had additional runner guidance beyond the prep prompt; both identities matter.
- `tools/bench/lib/events.mjs` already distinguishes observed usage, token categories and incomplete sessions. Both harness arms recorded an incomplete worker despite captured identities. The underlying cause is unproven. This is distinct from V2's rejected handoffs and empty directories. V3 stop records cannot establish exact worker cost.
- The pause required a private launcher guard. The original grant stopped before Candidate, which ran under a separate one-cell grant. `tools/bench/lib/authorization.mjs` and `tools/bench/run.mjs` enforce scope, reservation, lock and replay checks. A terminal stop is not a pause.
- `tools/bench/lib/runners.mjs` invokes Vanilla Pi with `--no-extensions --no-skills --no-mcp`, not `--no-context-files`. `run.mjs` defines Vanilla, Current (`current-warn`) and Candidate. No existing pair isolates skills alone.

## Shared contracts and constraints

A **cell** is one planned attempt at a specific task, arm, model route and pinned protocol. A **task group** contains all scheduled arms for one task in the frozen order. Bind evidence to the authorization ID, existing logical cell key, plan fingerprint, fixture tree, harness revision, actual prompt and instruction digests, grader and test-manifest digests, model route, tool permissions and timeout policy. Reject inconsistent joins; never use the output label alone as identity.

Add a versioned evidence envelope to new results. Preserve legacy fields and readers, explicitly distinguish absent legacy evidence from an empty successful result, and make unsupported versions ineligible for verification. A reader must not silently pool different protocols. Publish sanitized counts, stable IDs, bounded reason codes and opaque references only. Never publish raw diagnostics, prompts, model sessions, sensitive paths, source or arbitrary test labels through the new fields.

Report separately: execution, grader result, evidence completeness, accounting validity and eligibility for a verified win. An ordinary failing check is a measured failure, not a reason to retry or invalidate known usage. Missing required evidence, unsafe isolation, route mismatch or unknown usage blocks a verified win and further dispatch under the applicable stop policy. Preserve the original outcome even when later verification is unavailable. No default promotion, blanket live reviewer, host fallback, retroactive ledger edits, new provider, automatic retry, replacement task or change to model/check deadlines.

## P0 — Evidence required before another live comparison

### R1. Private, exact candidate replay

Capture the exact graded input before checks, including tracked edits, deletes, executable modes and allowed new files. Bind the private artifact to the pinned base and pre-check digest. Verify post-check equality and reconstruct in a fresh disposable workspace against that base before claiming replayability. Keep public redaction unchanged. Replay is offline, without provider credentials, network or writes to the original result. Reject unsafe paths, links, special files, unsupported changes and tampered or incomplete artifacts rather than silently dropping them.

**Proposed storage:** opt-in, owner-only, outside Git, model/grader mounts and published result roots; private directory `0700`, files `0600`, atomic publication, opaque reference, integrity digest and expiry. Require an approved protected storage backend before retaining raw code. Exclude credentials, environment dumps, agent state and sessions. If capture is prohibited or a suspected secret cannot safely be retained, mark replay unavailable; never substitute a sanitized patch. After expiry purge private bytes and report `expired`, retaining the sanitized receipt only.

**Acceptance / boundary:** At capture → isolated reconstruction → independent review, a synthetic source containing a harmless redaction trigger changes in the public diff but replays byte-for-byte privately. Base drift, changed bytes, missing files, grading mutation, traversal, symlinks, interrupted publication and expiry all prevent replay. A second replay changes neither ledger nor result. Scan reports and errors for synthetic sentinels. Check `node --test tools/bench/final-review.test.mjs tools/bench/isolated-run.test.mjs` with these cases and manually verify permissions, sandbox invisibility and purge.

### R2. Complete case-level results independent of log tails

Freeze an ordered required-case manifest before dispatch for structured tasks. Use a grader-owned result channel, not candidate stdout or TAP-like text printed by the submission. Record manifest version/hash, stable case ID, parent ID where needed, outcome (`passed`, `failed`, `skipped`, `todo`, `cancelled`, `missing`), duration when known and sanitized failure classification. Resolve display names only from the trusted manifest. Keep bounded output tails for diagnostics, never as the scoring source. Preserve existing non-structured task grading; label case details unavailable rather than inventing a denominator.

**Acceptance / boundary:** At grader → result → report, a nine-case fixture failing cases 2 and 5 followed by more than 2,000 characters of noise still reports those exact IDs, 7 passes, 2 failures and no acceptance. A different 7/9 pair is distinguishable. Reject duplicate/unknown IDs, malformed or oversized reports, forged stdout, manifest drift and count/exit contradictions. Missing or cancelled cases cannot pass; valid failed cases survive an interrupted end marker as partial evidence. A valid 9/9 with successful exit passes. Check `node --test tools/bench/run.test.mjs tools/bench/isolated-run.test.mjs` and compare the sanitized matrix to the frozen manifest offline.

### R3. Reconcile worker completion and accounting

First reproduce the incomplete-session symptom with synthetic records at the producer → durable state → collector boundary. Distinguish delayed flush, lost terminal events, genuine interruption and rejected pre-dispatch calls. Do not infer the cause from a worker ID. Publish terminal evidence only after required usage and identity records are durable. Reconcile each launched worker and resume segment exactly once by stable identity; allow bounded synchronization for a demonstrated publication race, never a new model call. Retain the existing exact, mode-matched pre-dispatch proof requirement. If no cause is reproduced, report the gap and keep the fix open.

**Acceptance / boundary:** A deterministic regression fails before the correction and passes afterward. A completed worker whose final write is delayed is counted once after durable completion; five real launches plus two proven refusals count five. A genuinely incomplete worker among six identified workers, ambiguous empty directories, malformed index, conflicting totals, duplicate terminal evidence or wrong route cannot become a verified total. Preserve observed lower bounds, null unknown totals and distinct reason codes for identity vs usage. Confirm no next reservation on terminal evidence failure. Check `node --test .pi/extensions/subagent/test/bench.test.ts tools/bench/isolated-run.test.mjs` plus the affected producer lifecycle test; retain before/after evidence without raw sessions.

## P1 — Reporting and controlled comparisons

### R4. Separate token categories and report comparable costs

Expose fresh input, cache reads, cache writes and output for parent, workers and combined totals. Preserve observed partial counts separately from verified counts. Normalize using the recorded provider convention; do not add a cache category already included in another field. Keep unavailable categories null, not zero. Reconcile against provider totals and the ledger; unexplained discrepancies remain unknown. Do not change reservation units or infer price from token count.

**Acceptance / boundary:** At event parser → saved result → summary, disjoint synthetic counts `100 + 800 + 20 + 80` reconcile to `1,000`; test missing cache information, zero usage, resumed workers, a provider reporting inclusive input and a partial worker. Show attempts, passes, verified wins, failures, rework and interventions before time, tokens, cost and tool/worker counts. Include failed attempts in cost per verified win; suppress that metric for unknown cost or zero wins. Report sample sizes and route differences; no same-model claim for mixed routes. Check `node --test .pi/extensions/subagent/test/bench.test.ts tools/bench/run.test.mjs` and manually reconcile a generated multi-arm report against its synthetic ledger.

### R5. Pause at a task boundary and continue safely

Proposed operator controls: `--pause-after-task <task-id>` on a frozen plan and a durable `pause` request for an active plan, plus explicit `resume <plan-id>` (benchmark scheduling, **not** `subagent_resume`). Persist a pause request under the same lock used for reservations. Acknowledge the exact boundary, reject unknown or already passed targets, and finish only the authorized task group. Check the boundary before reserving, emitting a start or creating a profile for the next group. Record the completed prefix, next cell, remaining ordered cells and reason. Release the lock and close temporary credentials on pause. A repeated pause is harmless.

**Acceptance / boundary:** With a stub three-arm, three-task plan, request pause during arm two. Arm three finishes even if a check fails normally; exactly three attempts, zero fourth-cell starts or reservations, six unrun, clean pause status, no simulated launcher failure. After restart two simultaneous resumes dispatch cell four once. Reject stale fingerprints, pending ambiguous attempts, spent/expired grants, route drift and previously attempted cells. Terminal integrity, authorization or budget stops take precedence even mid-group; no implicit new grant, replay or reset. A continuation needs a valid explicit scope covering only unrun work and auditable prior spend. Check `node --test tools/bench/run.test.mjs tools/bench/isolated-run.test.mjs` with crash and lock-contention fixtures and inspect the persisted plan/ledger after each transition.

### R6. Add an opt-in skills-only Pi arm

Proposed `--arm skills-only`: match Vanilla's pinned Pi build, model, fixture, prompt, context-file policy, built-in tools, isolation and deadlines. Keep extensions and MCP disabled. Expose only an explicitly frozen skills manifest from a read-only source, not host/user discovery, other packages, orchestration guidance, worker tools or candidate flags. Preserve user-only skill locks. Record available skill IDs and content digests separately from actual loads and their instruction overhead. Refuse the arm if isolation or exposure cannot be demonstrated. Keep the original three-arm defaults intact.

**Acceptance / boundary:** At CLI → arm registry → authorization → sandbox → report, an offline probe observes an allowed skill only in skills-only vs Vanilla, with no unexpected skills, extensions, MCP, worker dispatch or project overrides. A zero-load run remains distinguishable from unavailable skills. Reject unpinned content, a forbidden skill, a legacy three-arm grant and unsupported runners. Verify distinct result keys and matched Vanilla/skills-only pairs. Current and Candidate routing must not change. Check `node --test tools/bench/run.test.mjs tools/bench/isolation.test.mjs tools/bench/skills.test.mjs` and inspect a token-free dry-run plan and sandbox inventory; flags alone are insufficient.

## Delivery, verification and remaining decisions

R1–R3 may be developed independently against the common envelope. R4 consumes R3; R5 uses R1–R3 stop reasons; R6 requires R4–R5 before a live comparison. The commands above name existing test boundaries to extend, not evidence that these future checks already pass. Before rollout run `node tools/quality-gate.mjs --stage final_gate` and `node tools/branch-base.mjs`; demonstrate legacy read compatibility, a full stub matrix with failures, pause/restart and leak checks. Roll back by disabling new writes/arms while retaining compatible readers, stop records, expiry and purge obligations. No acceptance or efficiency claim from this specification.

**Owner decisions before implementation or live use:**

1. Approve a private storage backend, access owner and retention period (proposal: seven days maximum, shorter on request). Until approved, no raw retention. Source artifacts can themselves contain secrets.
2. Approve the skills allowlist and whether the first experiment is a matched Vanilla/skills-only pair (recommended) or a new four-arm plan. Skill discovery itself changes prompt overhead; measure it separately.
3. Before any live launch, freeze task coverage, order, repeats, models, budget, reservation, expiry and stop policy through [wave1-09](tickets/2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md). No prior approval carries over. Published comparisons must disclose incomplete coverage and may not treat a measured failure as missing or a stopped cell as a failure.
